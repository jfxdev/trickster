import { isProviderError, type Clock } from '@trickster/sdk';
import type { Fetched, Loaded } from './cache/response-cache.js';
import { failure } from './execution/failure.js';
import type {
  ExecutionOptions,
  ExecutionOutcome,
  ProviderExecutor,
  ProviderIdentity,
} from './execution/provider-executor.js';
import type { CacheOutcome, Instrumentation } from './instrumentation.js';
import { createScheduler } from './network/scheduler.js';

/**
 * Calls given up on whose provider has not returned. A provider that ignores cancellation gets no
 * more work once it has collected this many.
 */
const MAX_ABANDONED = 4;

export interface ProviderCallsOptions {
  readonly executor: ProviderExecutor;
  readonly clock: Clock;
  readonly instrumentation: Instrumentation;
  readonly limits: {
    readonly concurrency: number;
    readonly providerConcurrency: number;
    readonly queueSize: number;
    readonly providerTimeoutMs: number;
  };
}

export interface ProviderCalls {
  /** Never rejects. */
  run<T>(
    operation: 'search' | 'health',
    provider: ProviderIdentity,
    signal: AbortSignal,
    call: (options: ExecutionOptions) => Promise<ExecutionOutcome<T>>,
  ): Promise<Fetched<T>>;
  /** Refuses calls that are waiting or still to come. */
  close(): void;
}

export function cacheOutcome<T>(loaded: Loaded<T>): CacheOutcome {
  if (loaded.ok && loaded.stale !== undefined) return 'stale';
  if (loaded.coalesced) return 'coalesced';
  return loaded.ok && loaded.origin === 'cache' ? 'hit' : 'miss';
}

/**
 * Bounds how many provider calls run at once. Providers take turns. How often a call may reach the
 * source, and whether it is tried again, is up to the network governor (ADR 003).
 */
export function createProviderCalls(options: ProviderCallsOptions): ProviderCalls {
  const { executor, clock, instrumentation, limits } = options;
  const scheduler = createScheduler({
    slots: { call: limits.concurrency },
    queueSize: limits.queueSize,
  });

  const abandoned = ({ id }: ProviderIdentity) =>
    executor.providers().find(({ manifest }) => manifest.id === id)?.abandoned ?? 0;

  async function admitted<T>(
    provider: ProviderIdentity,
    signal: AbortSignal,
    call: (options: ExecutionOptions) => Promise<ExecutionOutcome<T>>,
  ): Promise<Fetched<T>> {
    const deadline = clock.now() + limits.providerTimeoutMs;
    const expiry = new AbortController();
    const timer = setTimeout(() => {
      expiry.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    }, limits.providerTimeoutMs);
    const bounded = AbortSignal.any([signal, expiry.signal]);
    try {
      const release = await scheduler.acquire({
        providerId: provider.id,
        kind: 'call',
        maxPerSource: limits.providerConcurrency,
        signal: bounded,
      });
      try {
        if (abandoned(provider) >= MAX_ABANDONED)
          return { ok: false, error: failure('UNAVAILABLE') };
        return await call({ signal: bounded, timeoutMs: deadline - clock.now() });
      } finally {
        release();
      }
    } catch (error) {
      return {
        ok: false,
        error: isProviderError(error) ? failure(error.code, error.retry) : failure('INTERNAL'),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    run: async (operation, provider, signal, call) => {
      const startedAt = clock.now();
      const result = await admitted(provider, signal, call);
      instrumentation.record({
        type: 'provider-call',
        operation,
        providerId: provider.id,
        outcome: result.ok ? 'ok' : result.error.code,
        durationMs: clock.now() - startedAt,
      });
      return result;
    },
    close: () => {
      scheduler.close();
    },
  };
}
