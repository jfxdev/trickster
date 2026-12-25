import type { Clock } from '@trickster/sdk';
import type { LocalCacheStore } from '../../application/cache/cache-store.js';

/** A value that takes more than this share of the budget would push out too many others. */
const MAX_ENTRY_SHARE = 1 / 8;
/** Estimated cost of an entry apart from its text. */
const ENTRY_OVERHEAD_BYTES = 256;

export interface MemoryStoreOptions {
  readonly clock: Clock;
  readonly maxBytes: number;
  readonly maxEntries: number;
}

export interface MemoryStoreStats {
  readonly entries: number;
  readonly bytes: number;
  /** Values dropped to make room, as opposed to expired ones. */
  readonly evictions: number;
}

export interface MemoryStore extends LocalCacheStore {
  stats(): MemoryStoreStats;
}

interface Entry {
  readonly value: string;
  readonly bytes: number;
  readonly expiresAt: number;
}

/** Drops the least recently used values once a budget is exceeded. */
export function createMemoryStore(options: MemoryStoreOptions): MemoryStore {
  const { clock, maxBytes, maxEntries } = options;
  // Insertion order is the order of use: a value that is read moves to the back.
  const entries = new Map<string, Entry>();
  let bytes = 0;
  let evictions = 0;

  function remove(key: string): void {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    bytes -= entry.bytes;
  }

  function removeExpired(): void {
    const now = clock.now();
    for (const [key, { expiresAt }] of entries) if (expiresAt <= now) remove(key);
  }

  function read(key: string): string | undefined {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    entries.delete(key);
    entries.set(key, entry);
    if (entry.expiresAt > clock.now()) return entry.value;
    remove(key);
    return undefined;
  }

  function write(key: string, value: string, ttlMs: number): void {
    remove(key);
    // Strings take up to two bytes per character.
    const size = (key.length + value.length) * 2 + ENTRY_OVERHEAD_BYTES;
    if (!(ttlMs > 0) || size > maxBytes * MAX_ENTRY_SHARE) return;
    const full = () => bytes + size > maxBytes || entries.size >= maxEntries;
    if (full()) removeExpired();
    for (const oldest of entries.keys()) {
      if (!full()) break;
      remove(oldest);
      evictions += 1;
    }
    entries.set(key, { value, bytes: size, expiresAt: clock.now() + ttlMs });
    bytes += size;
  }

  return Object.freeze({
    get: (key: string) => Promise.resolve(read(key)),
    set: (key: string, value: string, ttlMs: number) => {
      write(key, value, ttlMs);
      return Promise.resolve();
    },
    delete: (key: string) => {
      remove(key);
      return Promise.resolve();
    },
    stats: () => ({ entries: entries.size, bytes, evictions }),
  });
}
