export interface StoreOptions {
  /**
   * Whether the value is known to be harmless and may leave this process. Without it, it may not.
   * Asked only by a store that shares.
   */
  readonly shareable?: () => boolean;
}

/**
 * A bounded store of text. It **never rejects**: a store that cannot be reached behaves as if it
 * were empty, so that a cache can never fail a search.
 */
export interface CacheStore {
  get(key: string): Promise<string | undefined>;
  /** Keeps the value for at most `ttlMs`, and may drop it at any time. */
  set(key: string, value: string, ttlMs: number, options?: StoreOptions): Promise<void>;
  /**
   * Forgets the value for certain. From this call on, no `get` finds what was stored before, even if
   * a part of the store is out of reach or loses the deletion.
   */
  delete(key: string): Promise<void>;
}

/**
 * A store outside this process, which may be out of reach, lose what it was told, or come back with
 * what it held earlier. It never rejects either.
 */
export interface SharedStore {
  /**
   * Counts the connections made so far. A deletion over an earlier one may have been undone, for
   * instance by a server that restarted from an older snapshot.
   */
  session(): number;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** Whether the store has confirmed that the value is gone. */
  delete(key: string): Promise<boolean>;
}
