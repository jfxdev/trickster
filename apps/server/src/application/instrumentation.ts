import type { Category } from '@trickstarr/sdk';
import type { ExecutionErrorCode } from './execution/provider-executor.js';
import type { Impact } from './network/failure.js';
import type { ResolutionErrorCode } from './resolution/result.js';
import type { ReleaseIdentity } from './search/result.js';

/** What a provider can be asked to do. */
export type ProviderOperation = 'search' | 'resolve' | 'health';

export type SearchOutcome =
  /** Every provider answered. */
  | 'complete'
  /** At least one provider failed or was cut short. */
  | 'partial'
  /** Every provider failed. */
  | 'failed'
  | 'cancelled';

export type CacheOutcome = 'hit' | 'miss' | 'coalesced' | 'stale';

/** Why a search stopped following a provider that had more to offer. */
export type Truncation = 'repeated-cursor' | 'depth-limit' | 'result-limit';

/**
 * Something that happened, for counting. Its fields only take values from small, fixed sets, apart
 * from provider IDs, of which there are as many as registered providers. Never carries a query, a
 * reference or a cursor.
 */
export type ApplicationEvent =
  | {
      readonly type: 'search';
      readonly outcome: SearchOutcome;
      readonly continued: boolean;
      readonly durationMs: number;
      readonly results: number;
      readonly duplicates: number;
    }
  | {
      readonly type: 'ranking';
      readonly category: Category;
      readonly releases: number;
      readonly durationMs: number;
    }
  | {
      readonly type: 'refused-search';
      readonly reason: 'overloaded' | 'closing' | 'invalid-request' | 'invalid-cursor';
    }
  | {
      readonly type: 'provider-call';
      readonly operation: ProviderOperation;
      readonly providerId: string;
      readonly outcome: 'ok' | ExecutionErrorCode;
      readonly durationMs: number;
    }
  | {
      readonly type: 'cache';
      readonly operation: 'search' | 'health';
      readonly providerId: string;
      readonly outcome: CacheOutcome;
    }
  | {
      readonly type: 'resolution';
      /** What is known about the artifact, or why there is none. */
      readonly outcome: ReleaseIdentity['status'] | ResolutionErrorCode;
      /** Shared the call of an identical request. */
      readonly coalesced: boolean;
      readonly durationMs: number;
    }
  | { readonly type: 'truncated'; readonly providerId: string; readonly reason: Truncation }
  | { readonly type: 'shared-cache-unavailable' };

/** Like {@link ApplicationEvent}, and as bounded, but about the way of a request into and out of the service. */
export type OperationalEvent =
  | {
      readonly type: 'http-request';
      readonly method: string;
      /** The pattern of the path, never the path itself. */
      readonly route: string;
      readonly statusCode: number;
      readonly durationMs: number;
    }
  | { readonly type: 'refused-request'; readonly reason: 'rate' | 'overload' }
  | { readonly type: 'wrong-credential'; readonly credential: 'api-key' | 'password' }
  | {
      readonly type: 'wait';
      /** A slot for a call of a provider or for one to a source, or a turn under the rate limits. */
      readonly for: 'provider-slot' | 'source-slot' | 'rate-limit';
      readonly durationMs: number;
    }
  | {
      readonly type: 'source-call';
      readonly providerId: string;
      /** `neutral` says nothing about the source, such as a call that was cancelled. */
      readonly outcome: Impact;
    }
  | { readonly type: 'source-retry'; readonly providerId: string }
  | {
      readonly type: 'source-refused';
      readonly providerId: string;
      /** The source is suspended, or the rate limits leave no time before the deadline. */
      readonly reason: 'suspended' | 'rate-limit';
    };

export type RecordOperation = (event: OperationalEvent) => void;

export interface Instrumentation {
  record(event: ApplicationEvent): void;
}

export interface Measurement {
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
}

export interface CounterSnapshot {
  /** Occurrences by event and dimensions, such as `cache/search/mock/hit`. */
  readonly counts: Readonly<Record<string, number>>;
  readonly durations: Readonly<Record<string, Measurement>>;
}

export interface Counters extends Instrumentation {
  snapshot(): CounterSnapshot;
}

/** Totals since startup, for diagnostics. What `/metrics` publishes is counted by `createMetricsRecorder`. */
export function createCounters(): Counters {
  const counts = new Map<string, number>();
  const durations = new Map<string, Measurement>();

  const count = (key: string, by = 1) => {
    counts.set(key, (counts.get(key) ?? 0) + by);
  };
  const measure = (key: string, milliseconds: number) => {
    const {
      count: calls,
      totalMs,
      maxMs,
    } = durations.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
    durations.set(key, {
      count: calls + 1,
      totalMs: totalMs + milliseconds,
      maxMs: Math.max(maxMs, milliseconds),
    });
  };

  return Object.freeze({
    record: (event: ApplicationEvent) => {
      switch (event.type) {
        case 'search': {
          const page = event.continued ? 'next' : 'first';
          count(`search/${page}/${event.outcome}`);
          count('search-results', event.results);
          count('search-duplicates', event.duplicates);
          measure('search', event.durationMs);
          return;
        }
        case 'ranking':
          count(`ranking/${event.category}`);
          count('ranked-releases', event.releases);
          measure('ranking', event.durationMs);
          return;
        case 'refused-search':
          count(`refused-search/${event.reason}`);
          return;
        case 'provider-call':
          count(`provider-call/${event.operation}/${event.providerId}/${event.outcome}`);
          measure(`provider-call/${event.operation}/${event.providerId}`, event.durationMs);
          return;
        case 'cache':
          count(`cache/${event.operation}/${event.providerId}/${event.outcome}`);
          return;
        case 'resolution':
          count(`resolution/${event.outcome}`);
          if (event.coalesced) count('resolution-coalesced');
          measure('resolution', event.durationMs);
          return;
        case 'truncated':
          count(`truncated/${event.providerId}/${event.reason}`);
          return;
        case 'shared-cache-unavailable':
          count('shared-cache-unavailable');
      }
    },
    snapshot: () => ({
      counts: Object.fromEntries(counts),
      durations: Object.fromEntries(durations),
    }),
  });
}
