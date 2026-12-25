/**
 * A bounded store of text. It **never rejects**: a store that cannot be reached behaves as if it
 * were empty, so that a cache can never fail a search.
 */
export interface CacheStore {
  get(key: string): Promise<string | undefined>;
  /** Keeps the value for at most `ttlMs`, and may drop it at any time. */
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** A store that cannot be reached may still return the value later, until it expires. */
  delete(key: string): Promise<void>;
}
