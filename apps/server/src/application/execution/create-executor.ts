import type { Clock, ProviderManifest, ReleaseRef, SearchQuery } from '@trickstarr/sdk';
import { AppError } from '../../domain/errors.js';
import { abortError, isTimeout } from '../network/failure.js';
import { LIMIT_CEILINGS } from '../network/limits.js';
import type { ProviderLoggerFactory } from '../ports.js';
import { diagnose, failure } from './failure.js';
import { readArtifact, readHealth, readSearchPage } from './output.js';
import type {
  ExecutionErrorCode,
  ExecutionFailure,
  ExecutionOptions,
  ExecutionOutcome,
  ProviderExecutor,
  ProviderIdentity,
  ProviderStatus,
} from './provider-executor.js';

/** The most time one call may be given. */
export const MAX_EXECUTION_MS = LIMIT_CEILINGS.deadlineMs;

export type ProviderRequest =
  | { readonly operation: 'search'; readonly query: SearchQuery }
  | { readonly operation: 'resolve'; readonly ref: ReleaseRef }
  | { readonly operation: 'health' };

export interface ProviderCall {
  readonly manifest: ProviderManifest;
  readonly request: ProviderRequest;
  /** Aborts when the call ends, for whatever reason, including success. */
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
}

/**
 * Reaches the provider's code, and is all that differs between executors. The result and any error
 * are taken as untrusted, so neither needs checking here.
 */
export type ProviderInvoker = (call: ProviderCall) => unknown;

export interface ExecutorOptions {
  readonly providers: readonly {
    readonly manifest: ProviderManifest;
    readonly enabled: boolean;
  }[];
  readonly invoke: ProviderInvoker;
  readonly clock: Clock;
  readonly logger: ProviderLoggerFactory;
}

interface Slot {
  readonly manifest: ProviderManifest;
  readonly enabled: boolean;
  readonly stop: AbortController;
  draining: boolean;
  active: number;
  abandoned: number;
  /** Told when the last active call has ended. */
  idle: (() => void)[];
}

function statusOf({ manifest, enabled, draining, active, abandoned }: Slot): ProviderStatus {
  const leaving = active > 0 ? 'draining' : 'stopped';
  const lifecycle = !enabled ? 'disabled' : draining ? leaving : 'ready';
  return Object.freeze({ manifest, lifecycle, active, abandoned });
}

/** Settles with the work, or as soon as the signal aborts. */
function untilAborted(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal));
    };
    // The provider has already been called, and an abort during that call fires no event here.
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject);
  });
}

async function drain(slot: Slot, graceMs: number): Promise<void> {
  slot.draining = true;
  if (slot.active === 0) return;
  const timer = setTimeout(() => {
    slot.stop.abort();
  }, graceMs);
  // Aborting ends every active call, whether or not its provider cooperates.
  await new Promise<void>((resolve) => {
    slot.idle.push(resolve);
  });
  clearTimeout(timer);
}

/**
 * Admission, deadlines, lifecycle, output validation and error normalization around an invoker. See
 * ADR 013.
 */
export function createExecutor(options: ExecutorOptions): ProviderExecutor {
  const { invoke, clock, logger } = options;
  const slots = new Map<string, Slot>(
    options.providers.map(({ manifest, enabled }) => [
      manifest.id,
      {
        manifest,
        enabled,
        stop: new AbortController(),
        draining: false,
        active: 0,
        abandoned: 0,
        idle: [],
      },
    ]),
  );

  function admit({ id, version }: ProviderIdentity): Slot | ExecutionErrorCode {
    const slot = slots.get(id);
    if (slot === undefined) return 'UNKNOWN_PROVIDER';
    if (!slot.enabled) return 'PROVIDER_DISABLED';
    if (slot.manifest.version !== version) return 'VERSION_MISMATCH';
    return slot.draining ? 'PROVIDER_STOPPED' : slot;
  }

  function report({ id, version }: ProviderManifest, operation: string, error: unknown) {
    const { failure: found, reason } = diagnose(error);
    const { code } = found;
    // These need a fix in the provider. The others are ordinary answers of a source.
    const broken = code === 'INTERNAL' || code === 'INVALID_OUTPUT' || code === 'PARSE_FAILED';
    logger(id)[broken ? 'warn' : 'debug']('provider call failed', {
      operation,
      version,
      code,
      reason,
    });
    return found;
  }

  async function run<T>(
    slot: Slot,
    request: ProviderRequest,
    read: (output: unknown, manifest: ProviderManifest) => T,
    { signal: caller, timeoutMs }: ExecutionOptions,
  ): Promise<{ readonly value: T } | { readonly error: ExecutionFailure }> {
    const { manifest, stop } = slot;
    const allowedMs = timeoutMs > 0 ? Math.min(timeoutMs, MAX_EXECUTION_MS) : 0;
    const deadline = clock.now() + allowedMs;
    const own = new AbortController();
    const signal = AbortSignal.any([caller, stop.signal, own.signal]);

    /** Why the call must not go on, which overrides anything the provider says. */
    const interruption = (): ExecutionErrorCode | undefined => {
      if (signal.aborted) {
        if (stop.signal.aborted && signal.reason === stop.signal.reason) return 'PROVIDER_STOPPED';
        return isTimeout(signal) ? 'TIMEOUT' : 'CANCELLED';
      }
      // Code that never yields also keeps the timer from firing.
      return clock.now() >= deadline ? 'TIMEOUT' : undefined;
    };

    const early = interruption();
    if (early !== undefined) return { error: failure(early) };

    const timer = setTimeout(() => {
      own.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    }, allowedMs);
    slot.active += 1;
    const provider = { returned: false };
    // The constructor turns what a provider throws at once into a rejection.
    const work = new Promise<unknown>((resolve) => {
      resolve(invoke({ manifest, request, signal, deadline }));
    }).finally(() => {
      provider.returned = true;
    });
    try {
      const output = await untilAborted(work, signal);
      const value = read(output, manifest);
      // Last, because validation takes time too.
      const code = interruption();
      return code === undefined ? { value } : { error: failure(code) };
    } catch (error) {
      const code = interruption();
      return {
        error: code === undefined ? report(manifest, request.operation, error) : failure(code),
      };
    } finally {
      clearTimeout(timer);
      // Tears down requests the provider left behind, which would hold up its next call.
      own.abort();
      if (!provider.returned) {
        slot.abandoned += 1;
        const done = () => {
          slot.abandoned -= 1;
        };
        work.then(done, done);
      }
      slot.active -= 1;
      if (slot.active === 0) for (const wake of slot.idle.splice(0)) wake();
    }
  }

  async function execute<T>(
    identity: ProviderIdentity,
    request: ProviderRequest,
    read: (output: unknown, manifest: ProviderManifest) => T,
    call: ExecutionOptions,
  ): Promise<ExecutionOutcome<T>> {
    const provider = Object.freeze({ id: identity.id, version: identity.version });
    const slot = admit(provider);
    const result =
      typeof slot === 'string' ? { error: failure(slot) } : await run(slot, request, read, call);
    return Object.freeze(
      'error' in result ? { ok: false, provider, ...result } : { ok: true, provider, ...result },
    );
  }

  return Object.freeze<ProviderExecutor>({
    providers: () => [...slots.values()].map(statusOf),
    search: (provider, query, call) =>
      execute(
        provider,
        { operation: 'search', query },
        (output, manifest) => readSearchPage(output, query, manifest),
        call,
      ),
    resolve: (provider, ref, call) =>
      execute(provider, { operation: 'resolve', ref }, readArtifact, call),
    health: (provider, call) => execute(provider, { operation: 'health' }, readHealth, call),
    drain: async (providerId, graceMs) => {
      const slot = slots.get(providerId);
      if (slot === undefined) throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
      await drain(slot, graceMs);
    },
    close: async (graceMs) => {
      await Promise.all([...slots.values()].map((slot) => drain(slot, graceMs)));
    },
  });
}
