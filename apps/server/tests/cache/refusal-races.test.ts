import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createResponseCache,
  type Fetched,
  type LoadRequest,
} from '../../src/application/cache/response-cache.js';
import { failure } from '../../src/application/execution/failure.js';
import { createRefusalLog } from '../../src/application/execution/refusals.js';
import { createFakeShared, startCaches } from '../support/shared-store.js';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Mulberry32. The same seed always gives the same schedule. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const ID = 'source';
const FRESH_MS = 40;
const STALE_MS = 40;

/** Which run of the process asked the source, and how often the source had refused by then. */
interface Said {
  readonly run: number;
  readonly refusals: number;
}

/** One run of the process, wired as `pages.ts` wires its cache. */
function startRun(run: number, shared: ReturnType<typeof createFakeShared>) {
  const caches = startCaches(shared.store, { maxEntries: 6 });
  const log = createRefusalLog();
  const cache = createResponseCache<Said>({
    store: caches.store,
    clock: { now: () => Date.now() },
    random: () => 0,
    encode: (value) => ({ text: JSON.stringify(value), shareable: () => true }),
    decode: (stored) => stored as Said,
  });
  const load = async (query: number, delay: number, works: boolean) => {
    const refusals = log.count(ID);
    const request: LoadRequest<Said> = {
      key: `${String(refusals)}:${String(query)}`,
      signal: new AbortController().signal,
      lifetime: () => ({ freshMs: FRESH_MS, staleMs: STALE_MS }),
      withdrawn: () => log.count(ID) !== refusals,
      fetch: () => {
        const said: Said = { run, refusals: log.count(ID) };
        return new Promise<Fetched<Said>>((resolve) => {
          setTimeout(() => {
            resolve(works ? { ok: true, value: said } : { ok: false, error: failure('TIMEOUT') });
          }, delay);
        });
      },
    };
    return { asked: { run, refusals }, loaded: await cache.load(request) };
  };
  return {
    ...caches,
    load,
    refuse: () => {
      log.record(ID);
    },
  };
}

describe('whatever happens to the stores meanwhile', () => {
  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    'nothing from before a refusal is used after it (schedule %i)',
    async (seed) => {
      const random = randomFrom(seed);
      const shared = createFakeShared();
      let run = startRun(0, shared);
      let runs = 1;
      let snapshot = shared.snapshot();
      let release: (() => void) | undefined;
      const results: ReturnType<typeof run.load>[] = [];

      const actions: (() => unknown)[] = [
        () => {
          run.refuse();
        },
        () => run.evict(),
        () => (snapshot = shared.snapshot()),
        () => {
          shared.failOver(snapshot);
        },
        () => {
          shared.disconnect();
        },
        () => {
          shared.reconnect(random(2) === 0 ? snapshot : undefined);
        },
        () => {
          shared.allowDeletes(random(2) === 0);
        },
        () => {
          release?.();
          release = random(2) === 0 ? shared.hold() : undefined;
        },
        () => {
          if (random(4) === 0) run = startRun(runs++, shared);
        },
      ];
      for (let step = 0; step < 300; step += 1) {
        const action = random(actions.length * 3);
        if (action < actions.length) void actions[action]?.();
        else results.push(run.load(random(3), random(30), random(3) > 0));
        await vi.advanceTimersByTimeAsync(random(12));
      }
      release?.();
      await vi.advanceTimersByTimeAsync(1000);

      const origins = { source: 0, cache: 0, stale: 0 };
      for (const { asked, loaded } of await Promise.all(results)) {
        if (!loaded.ok) continue;
        origins[loaded.stale === undefined ? loaded.origin : 'stale'] += 1;
        expect(loaded.value.run).toBe(asked.run);
        expect(loaded.value.refusals).toBeGreaterThanOrEqual(asked.refusals);
      }
      // The schedules do exercise the cache.
      expect(origins.cache + origins.stale).toBeGreaterThan(0);
    },
  );
});
