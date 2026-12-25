/** What one search may cost. The network governor limits what its requests cost a source. */
export interface SearchSettings {
  /** Time for a whole search. Providers that take longer are reported as failed. */
  readonly deadlineMs: number;
  /** Time for one call of a provider in any operation, waiting for a slot included. */
  readonly providerTimeoutMs: number;
  /** Provider calls at once, over all providers and operations. */
  readonly concurrency: number;
  /** Calls of one provider at once, over all operations. */
  readonly providerConcurrency: number;
  /** Provider calls that may wait for a slot, over all providers and operations. */
  readonly queueSize: number;
  readonly maxSearches: number;
  /** Pages one search may ask of one provider. */
  readonly maxPagesPerSearch: number;
  /** Pages of one provider that can be reached by following cursors. */
  readonly maxDepth: number;
  /** Releases that can be reached by following cursors. */
  readonly maxResults: number;
  readonly cursorTtlSeconds: number;
}

/** Benchmark hypotheses, not guarantees. */
export const DEFAULT_SEARCH: SearchSettings = Object.freeze({
  deadlineMs: 30_000,
  providerTimeoutMs: 25_000,
  concurrency: 8,
  providerConcurrency: 2,
  queueSize: 100,
  maxSearches: 8,
  maxPagesPerSearch: 3,
  maxDepth: 20,
  maxResults: 500,
  cursorTtlSeconds: 900,
});

/** The most an operator may configure. */
export const SEARCH_CEILINGS: SearchSettings = Object.freeze({
  deadlineMs: 60_000,
  providerTimeoutMs: 60_000,
  concurrency: 32,
  providerConcurrency: 4,
  queueSize: 1000,
  maxSearches: 64,
  maxPagesPerSearch: 10,
  maxDepth: 100,
  maxResults: 2000,
  cursorTtlSeconds: 86_400,
});

const MIB = 1024 * 1024;

/** One page of one provider, as JSON. */
export const MAX_PAGE_BYTES = 2 * MIB;
/**
 * Pages one search holds at once. When they reach this size it asks for no more of them; those
 * already on their way, at most `concurrency`, may still exceed it.
 */
export const MAX_BUFFERED_BYTES = 32 * MIB;
/** The items of one response, as JSON. It ends early, with a cursor, before it would exceed this. */
export const MAX_RESPONSE_BYTES = 4 * MIB;
