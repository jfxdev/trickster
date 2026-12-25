import type { CacheStore } from '../../application/cache/cache-store.js';

/**
 * This process's memory first, then a shared store. Everything is written to both, so losing the
 * shared one loses nothing that this process has fetched itself.
 */
export function createTieredStore(local: CacheStore, shared: CacheStore): CacheStore {
  return Object.freeze({
    get: async (key: string) => (await local.get(key)) ?? (await shared.get(key)),
    set: async (key: string, value: string, ttlMs: number) => {
      await Promise.all([local.set(key, value, ttlMs), shared.set(key, value, ttlMs)]);
    },
    delete: async (key: string) => {
      await Promise.all([local.delete(key), shared.delete(key)]);
    },
  });
}
