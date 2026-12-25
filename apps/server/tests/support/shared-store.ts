import type { SharedStore } from '../../src/application/cache/cache-store.js';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { createTieredStore } from '../../src/infrastructure/cache/tiered-store.js';

/** A shared store whose failures the test decides. Its content outlives every process. */
export function createFakeShared() {
  const values = new Map<string, string>();
  let session = 1;
  let reachable = true;
  let deletes = true;
  let gate: Promise<void> | undefined;

  const store: SharedStore = {
    session: () => session,
    get: async (key) => {
      // What the server answers is settled when the command arrives, not when the answer does.
      const found = reachable ? values.get(key) : undefined;
      await gate;
      return found;
    },
    set: async (key, value) => {
      if (reachable) values.set(key, value);
      await gate;
    },
    delete: async (key) => {
      const confirmed = reachable && deletes;
      if (confirmed) values.delete(key);
      await gate;
      return confirmed;
    },
  };

  return {
    store,
    values,
    disconnect: () => {
      reachable = false;
    },
    /** With `snapshot`, the server has restarted from an earlier state of itself. */
    reconnect: (snapshot?: ReadonlyMap<string, string>) => {
      if (snapshot !== undefined) {
        values.clear();
        for (const [key, value] of snapshot) values.set(key, value);
      }
      reachable = true;
      session += 1;
    },
    snapshot: () => new Map(values),
    /** Another server takes over with an earlier state, and the client does not notice. */
    failOver: (snapshot: ReadonlyMap<string, string>) => {
      values.clear();
      for (const [key, value] of snapshot) values.set(key, value);
    },
    /** Whether deletions work. Reads do in any case, as with a replica that is read-only. */
    allowDeletes: (allowed: boolean) => {
      deletes = allowed;
    },
    /** Holds back every answer until the returned function is called. */
    hold: () => {
      let open: () => void = () => undefined;
      gate = new Promise((resolve) => {
        open = resolve;
      });
      return () => {
        gate = undefined;
        open();
      };
    },
  };
}

/** The caches of one run of the process around a shared store. */
export function startCaches(
  shared: SharedStore,
  { clock = { now: () => Date.now() }, maxEntries = 100 } = {},
) {
  const local = createMemoryStore({ clock, maxBytes: 10_000_000, maxEntries });
  const store = createTieredStore({ local, shared });
  /** Pushes everything out of the local memory. */
  const evict = async () => {
    for (let index = 0; index < maxEntries; index += 1) {
      await local.set(`filler${String(index)}`, 'x', 1e9);
    }
  };
  return { local, store, evict };
}
