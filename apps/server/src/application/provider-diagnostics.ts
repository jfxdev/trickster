import {
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  searchQuerySchema,
  type Category,
  type Clock,
} from '@trickster/sdk';
import { failure } from './execution/failure.js';
import type { ExecutionErrorCode, ExecutionOutcome } from './execution/provider-executor.js';
import type { ApplicationEvent, Counters, ProviderOperation } from './instrumentation.js';
import type { Governor } from './network/governor.js';
import type { ProviderCalls } from './provider-calls.js';

export const DIAGNOSTIC_PAGE_SIZE = 5;
export const RECENT_FAILURE_LIMIT = 10;
export const OPERATIONS = [
  'search',
  'resolve',
  'health',
] as const satisfies readonly ProviderOperation[];

type DiagnosticFailure = {
  readonly operation: ProviderOperation;
  readonly code: ExecutionErrorCode;
  readonly at: number;
};

/** Retains only fixed codes, operation names and timestamps for registered providers. */
export function createDiagnosticHistory(clock: Clock) {
  const recent = new Map<string, readonly DiagnosticFailure[]>();
  return {
    record: (event: ApplicationEvent): void => {
      if (event.type !== 'provider-call' || event.outcome === 'ok') return;
      const { providerId, operation, outcome: code } = event;
      const newest = { operation, code, at: clock.now() };
      recent.set(
        providerId,
        [newest, ...(recent.get(providerId) ?? [])].slice(0, RECENT_FAILURE_LIMIT),
      );
    },
    errors: (id: string) => recent.get(id) ?? [],
  };
}

interface DiagnosticsOptions {
  readonly calls: Pick<ProviderCalls, 'providers' | 'health' | 'search'>;
  readonly counters: Pick<Counters, 'snapshot'>;
  readonly history: Pick<ReturnType<typeof createDiagnosticHistory>, 'errors'>;
  readonly network: Pick<Governor, 'status' | 'resetCircuit'> | undefined;
}

export type DiagnosticAction =
  | { readonly action: 'health' | 'reset' }
  | { readonly action: 'search'; readonly category: Category; readonly title: string };

function diagnosticError(code: ExecutionErrorCode, retryAfterMs: number | null = null) {
  return { kind: 'failure' as const, code, message: failure(code).message, retryAfterMs };
}

function report<T, Result>(outcome: ExecutionOutcome<T>, success: (value: T) => Result) {
  return outcome.ok
    ? success(outcome.value)
    : diagnosticError(outcome.error.code, outcome.error.retry?.retryAfterMs ?? null);
}

export type ProviderDiagnostics = ReturnType<typeof createProviderDiagnostics>;

export function createProviderDiagnostics({
  calls,
  counters,
  history,
  network,
}: DiagnosticsOptions) {
  const provider = (id: string) => calls.providers().find(({ manifest }) => manifest.id === id);
  return {
    inspect(id: string) {
      const entry = provider(id);
      if (entry === undefined) return undefined;
      const { manifest, lifecycle, active, abandoned } = entry;
      const source = network?.status(id);
      const { counts, durations } = counters.snapshot();
      return {
        version: manifest.version,
        lifecycle,
        manifestValid:
          providerManifestSchema.safeParse(manifest).success &&
          isSdkCompatible(manifest.sdk, SDK_VERSION),
        active,
        abandoned,
        circuit:
          source === undefined
            ? null
            : {
                state: source.breaker,
                retryAfterMs: source.retryAfterMs,
                active: source.active,
                queued: source.queued,
              },
        metrics: OPERATIONS.map((operation) => {
          const key = `provider-call/${operation}/${id}`;
          const { count, totalMs, maxMs } = durations[key] ?? { count: 0, totalMs: 0, maxMs: 0 };
          return { operation, count, succeeded: counts[`${key}/ok`] ?? 0, totalMs, maxMs };
        }),
        errors: [...history.errors(id)],
      };
    },
    async run(id: string, command: DiagnosticAction, signal: AbortSignal) {
      const entry = provider(id);
      if (entry === undefined) return undefined;
      const { manifest, lifecycle, active, abandoned } = entry;
      switch (command.action) {
        case 'health':
          return report(await calls.health(manifest, signal), ({ status, checkedAt }) => ({
            kind: 'health' as const,
            status,
            checkedAt,
          }));
        case 'search': {
          const { title, category } = command;
          const { pagination } = manifest.capabilities;
          const pageSize =
            pagination.mode === 'none'
              ? DIAGNOSTIC_PAGE_SIZE
              : Math.min(DIAGNOSTIC_PAGE_SIZE, pagination.maxPageSize);
          const query = searchQuerySchema.safeParse({ category, title, pageSize });
          if (!query.success) return diagnosticError('INVALID_QUERY');
          if (!manifest.categories.includes(category))
            return diagnosticError('UNSUPPORTED_CAPABILITY');
          return report(
            await calls.search(manifest, query.data, signal),
            ({ items, nextCursor }) => ({
              kind: 'search' as const,
              count: items.length,
              hasMore: nextCursor !== undefined,
            }),
          );
        }
        case 'reset':
          if (signal.aborted) return diagnosticError('CANCELLED');
          if (lifecycle !== 'ready' || network === undefined) {
            return { kind: 'reset' as const, status: 'unavailable' as const };
          }
          return {
            kind: 'reset' as const,
            status: active + abandoned > 0 ? ('busy' as const) : network.resetCircuit(id),
          };
      }
    },
  };
}
