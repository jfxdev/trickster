export interface CacheSettings {
  readonly searchTtlSeconds: number;
  readonly emptyTtlSeconds: number;
  readonly healthTtlSeconds: number;
  /** How long after its expiry a page may still stand in for a source that fails. */
  readonly staleIfErrorSeconds: number;
  /** Memory budget of everything cached in this process. */
  readonly maxBytes: number;
  readonly maxEntries: number;
}

const MIB = 1024 * 1024;

/** Benchmark hypotheses, not guarantees. */
export const DEFAULT_CACHE: CacheSettings = Object.freeze({
  searchTtlSeconds: 300,
  emptyTtlSeconds: 30,
  healthTtlSeconds: 30,
  staleIfErrorSeconds: 600,
  maxBytes: 128 * MIB,
  maxEntries: 10_000,
});

/** The most an operator may configure. */
export const CACHE_CEILINGS: CacheSettings = Object.freeze({
  searchTtlSeconds: 86_400,
  emptyTtlSeconds: 3600,
  healthTtlSeconds: 3600,
  staleIfErrorSeconds: 3600,
  maxBytes: 1024 * MIB,
  maxEntries: 100_000,
});

/** Zero turns the caching in question off. */
export const CACHE_MAY_BE_ZERO: ReadonlySet<keyof CacheSettings> = new Set([
  'searchTtlSeconds',
  'emptyTtlSeconds',
  'healthTtlSeconds',
  'staleIfErrorSeconds',
]);

/** The part of the memory budget set aside for what providers cache themselves. */
export const PROVIDER_CACHE_SHARE = 1 / 8;
/** The part set aside for the metadata of releases that may be resolved. */
export const KNOWN_RELEASES_SHARE = 1 / 16;
