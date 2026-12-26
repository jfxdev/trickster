import type { Category } from '@trickstarr/sdk';
import type { ExecutionErrorCode } from './execution/provider-executor.js';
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

/** Totals since startup. How they are published is not decided here. */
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
