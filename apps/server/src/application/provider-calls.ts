import {
  isProviderError,
  type Artifact,
  type Clock,
  type ProviderHealth,
  type ReleaseRef,
  type SearchPage,
  type SearchQuery,
} from '@trickstarr/sdk';
import type { Loaded } from './cache/response-cache.js';
import { failure } from './execution/failure.js';
import type {
  ExecutionOptions,
  ExecutionOutcome,
  ProviderExecutor,
  ProviderIdentity,
  ProviderStatus,
} from './execution/provider-executor.js';
import { createRefusalLog, REFUSALS, type RefusalLog } from './execution/refusals.js';
import type {
  CacheOutcome,
  Instrumentation,
  ProviderOperation,
  RecordOperation,
} from './instrumentation.js';
import { createScheduler, type SchedulerLoad } from './network/scheduler.js';

/**
 * Calls of one provider whose code has not returned: those still awaited and those given up. Any
 * awaited call may yet be given up, so both count, whatever the operation. Not less than the highest
 * `providerConcurrency`, or a healthy provider would be refused.
 */
export const MAX_UNRETURNED = 4;

export interface ProviderCallsOptions {
  readonly executor: ProviderExecutor;
  readonly clock: Clock;
  readonly instrumentation: Instrumentation;
  readonly record?: RecordOperation;
  /** Shared with whatever else notices refusals. */
  readonly refusals?: RefusalLog;
  readonly limits: {
    readonly concurrency: number;
    readonly providerConcurrency: number;
    readonly queueSize: number;
    readonly providerTimeoutMs: number;
  };
}

/**
 * How application services call providers: the only holder of the executor, and one admission policy
 * for every operation. Calls of all kinds share the slots, the queue, the turns that providers take
 * and the limit on calls that have not returned. See ADR 013.
 *
 * `search`, `resolve` and `health` **never reject**. The time for a call includes its wait for a slot;
 * a `signal` that aborts earlier shortens it. `UNAVAILABLE` also means that the queue is full, that the
 * provider has too many calls that did not return, or that the service is stopping.
 */
export interface ProviderCalls {
  /** Every registered provider, in registration order, including disabled ones. */
  providers(): readonly ProviderStatus[];
  search(
    provider: ProviderIdentity,
    query: SearchQuery,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome<SearchPage>>;
  resolve(
    provider: ProviderIdentity,
    ref: ReleaseRef,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome<Artifact>>;
  /** The provider's own probe. */
  health(
    provider: ProviderIdentity,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome<ProviderHealth>>;
  /**
   * How often the source has denied access or asked for a challenge, in any operation. What it said
   * while the count was lower must not be used any more. Nothing else follows from the number.
   */
  refusals(provider: ProviderIdentity): number;
  /**
   * Part of the key of whatever keeps or shares answers. It changes with every refusal, and when the
   * provider leaves service, so that neither a cache nor a call on its way answers for it any more. The
   * call that is made instead says why.
   */
  era(provider: ProviderIdentity): string;
  /** Whether the provider has queued, running or abandoned work. */
  hasPending(providerId: string): boolean;
  load(): SchedulerLoad;
  /** Refuses calls that are waiting or still to come. */
  close(): void;
}

export function cacheOutcome<T>(loaded: Loaded<T>): CacheOutcome {
  if (loaded.ok && loaded.stale !== undefined) return 'stale';
  if (loaded.coalesced) return 'coalesced';
  return loaded.ok && loaded.origin === 'cache' ? 'hit' : 'miss';
}

/** See {@link ProviderCalls}. How often a source is asked is up to the network governor (ADR 003). */
export function createProviderCalls(options: ProviderCallsOptions): ProviderCalls {
  const { executor, clock, instrumentation, limits, refusals = createRefusalLog() } = options;
  const { record = () => undefined } = options;
  const scheduler = createScheduler({
    slots: { call: limits.concurrency },
    queueSize: limits.queueSize,
  });

  let closed = false;

  const statusOf = (id: string) => executor.providers().find(({ manifest }) => manifest.id === id);

  type Run<T> = (options: ExecutionOptions) => Promise<ExecutionOutcome<T>>;

  async function admitted<T>(
    provider: ProviderIdentity,
    caller: AbortSignal,
    run: Run<T>,
  ): Promise<ExecutionOutcome<T>> {
    const refuse = (error = failure('UNAVAILABLE')): ExecutionOutcome<T> => ({
      ok: false,
      provider: { id: provider.id, version: provider.version },
      error,
    });
    // While the service is stopping that is the answer, whatever state a provider is in.
    if (closed) return refuse();
    // At once, so that a provider that is stuck or out of service cannot fill the queue.
    const status = statusOf(provider.id);
    if (status?.lifecycle !== 'ready') return run({ signal: caller, timeoutMs: 0 });
    if (status.abandoned >= MAX_UNRETURNED) return refuse();

    const deadline = clock.now() + limits.providerTimeoutMs;
    const expiry = new AbortController();
    const timer = setTimeout(() => {
      expiry.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    }, limits.providerTimeoutMs);
    const signal = AbortSignal.any([caller, expiry.signal]);
    try {
      const asked = clock.now();
      const release = await scheduler
        .acquire({
          providerId: provider.id,
          kind: 'call',
          maxPerSource: limits.providerConcurrency,
          signal,
        })
        .finally(() => {
          record({ type: 'wait', for: 'provider-slot', durationMs: clock.now() - asked });
        });
      try {
        const { lifecycle, active = 0, abandoned = 0 } = statusOf(provider.id) ?? {};
        // The executor counts a call before it first yields, so no other can slip in after this. It has
        // a better answer itself if the provider has left service meanwhile.
        if (lifecycle === 'ready' && active + abandoned >= MAX_UNRETURNED) return refuse();
        return await run({ signal, timeoutMs: deadline - clock.now() });
      } finally {
        release();
      }
    } catch (error) {
      return refuse(
        isProviderError(error) ? failure(error.code, error.retry) : failure('INTERNAL'),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function call<T>(
    operation: ProviderOperation,
    provider: ProviderIdentity,
    signal: AbortSignal,
    run: Run<T>,
  ): Promise<ExecutionOutcome<T>> {
    // An old reference may name a provider that is gone. That needs no slot, and its ID must not
    // become a new name among the counters.
    if (statusOf(provider.id) === undefined) return run({ signal, timeoutMs: 0 });
    const startedAt = clock.now();
    const outcome = await admitted(provider, signal, run);
    if (!outcome.ok && REFUSALS.has(outcome.error.code)) refusals.record(provider.id);
    instrumentation.record({
      type: 'provider-call',
      operation,
      providerId: provider.id,
      outcome: outcome.ok ? 'ok' : outcome.error.code,
      durationMs: clock.now() - startedAt,
    });
    return outcome;
  }

  return Object.freeze<ProviderCalls>({
    providers: () => executor.providers(),
    search: (provider, query, signal) =>
      call('search', provider, signal, (bounds) => executor.search(provider, query, bounds)),
    resolve: (provider, ref, signal) =>
      call('resolve', provider, signal, (bounds) => executor.resolve(provider, ref, bounds)),
    health: (provider, signal) =>
      call('health', provider, signal, (bounds) => executor.health(provider, bounds)),
    refusals: ({ id }) => refusals.count(id),
    era: (provider) =>
      `${String(refusals.count(provider.id))}${statusOf(provider.id)?.lifecycle === 'ready' ? '' : ':out'}`,
    hasPending: (id) => {
      const { active, queued } = scheduler.stats(id);
      const abandoned = statusOf(id)?.abandoned ?? 0;
      return active + queued + abandoned > 0;
    },
    load: () => scheduler.load(),
    close: () => {
      closed = true;
      scheduler.close();
    },
  });
}
