import { randomBytes } from 'node:crypto';
import type { CacheStore, SharedStore } from '../../application/cache/cache-store.js';
import { createTokenSealer } from '../token-sealer.js';

export interface TieredStoreOptions {
  readonly local: CacheStore;
  readonly shared: SharedStore;
}

/**
 * This process's memory first, then a shared store, which holds what no longer fits. Everything is
 * written to both, so losing the shared one loses nothing that still fits.
 *
 * A value is found again only under the namespace it was stored in. The namespace changes whenever it
 * is uncertain whether the shared store still has something that was deleted: with every run of the
 * process, every connection and every deletion that was not confirmed. So a deleted value cannot come
 * back, and there is no list of deleted keys to keep. What is left behind expires. See ADR 004.
 */
export function createTieredStore(options: TieredStoreOptions): CacheStore {
  const { local, shared } = options;
  // Random, not derived from a secret, so that nothing can find or read what this run has stored once
  // it has ended.
  const runId = randomBytes(9).toString('base64url');
  const sealer = createTokenSealer({ encryption: randomBytes(32), digest: randomBytes(32) });
  let unconfirmed = 0;
  let deletions = 0;
  // As many entries as there are deletions on their way, each of which takes a limited time.
  const deleting = new Map<string, number>();

  const nameOf = (key: string) =>
    `${runId}.${String(shared.session())}.${String(unconfirmed)}:${key}`;

  async function recall(key: string): Promise<string | undefined> {
    if (deleting.has(key)) return undefined;
    const name = nameOf(key);
    const before = deletions;
    const sealed = await shared.get(name);
    // The answer may be from before a deletion that has happened meanwhile.
    if (sealed === undefined || deletions !== before || nameOf(key) !== name) return undefined;
    const text = sealer.open(sealed);
    if (text === undefined) return undefined;
    const [sealedFor, value] = JSON.parse(text) as [string, string];
    // Sealing alone would not notice that values have been swapped.
    return sealedFor === name ? value : undefined;
  }

  async function forget(key: string): Promise<void> {
    deletions += 1;
    deleting.set(key, (deleting.get(key) ?? 0) + 1);
    try {
      const [confirmed] = await Promise.all([shared.delete(nameOf(key)), local.delete(key)]);
      if (!confirmed) unconfirmed += 1;
    } finally {
      const left = (deleting.get(key) ?? 1) - 1;
      if (left === 0) deleting.delete(key);
      else deleting.set(key, left);
    }
  }

  return Object.freeze<CacheStore>({
    get: async (key) => (await local.get(key)) ?? (await recall(key)),
    set: async (key, value, ttlMs, { shareable } = {}) => {
      if (shareable?.() !== true) {
        // An older value that could be shared must not outlast this one.
        await Promise.all([forget(key), local.set(key, value, ttlMs)]);
        return;
      }
      const name = nameOf(key);
      const sealed = sealer.seal(JSON.stringify([name, value]));
      await Promise.all([local.set(key, value, ttlMs), shared.set(name, sealed, ttlMs)]);
    },
    delete: forget,
  });
}
