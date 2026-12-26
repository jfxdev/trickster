import { createFakeClock } from '@trickstarr/provider-testing';
import { describe, expect, it } from 'vitest';
import {
  createResponseCache,
  type Fetched,
  type LoadRequest,
} from '../../src/application/cache/response-cache.js';
import { failure } from '../../src/application/execution/failure.js';
import type { ExecutionErrorCode } from '../../src/application/execution/provider-executor.js';
import { createFakeShared, startCaches } from '../support/shared-store.js';

const FRESH_MS = 1000;
const STALE_MS = 500;
const failed = (code: ExecutionErrorCode): Fetched<string> => ({ ok: false, error: failure(code) });
const found = (value: string): Fetched<string> => ({ ok: true, value });

function setup() {
  const clock = createFakeClock();
  const shared = createFakeShared();
  /** One run of the process. Call it again to restart. */
  const run = () => {
    const caches = startCaches(shared.store, { clock, maxEntries: 4 });
    const cache = createResponseCache<string>({
      store: caches.store,
      clock,
      random: () => 0,
      encode: (value) => ({
        text: JSON.stringify(value),
        shareable: () => !value.startsWith('private'),
      }),
      decode: (stored) => (typeof stored === 'string' ? stored : undefined),
    });
    const load = (answer: Fetched<string>, options: Partial<LoadRequest<string>> = {}) =>
      cache.load({
        key: 'k',
        signal: new AbortController().signal,
        lifetime: () => ({ freshMs: FRESH_MS, staleMs: STALE_MS }),
        fetch: () => Promise.resolve(answer),
        ...options,
      });
    return { ...caches, load };
  };
  return { clock, shared, run };
}

type Run = ReturnType<ReturnType<typeof setup>['run']>;

/** Nothing is left that could stand in for the source, now or when it fails for a passing reason. */
async function expectGone({ load }: Pick<Run, 'load'>): Promise<void> {
  expect(await load(failed('UNAVAILABLE'))).toMatchObject({
    ok: false,
    error: { code: 'UNAVAILABLE' },
  });
}

describe('the shared store', () => {
  it('holds what no longer fits into memory', async () => {
    const { run } = setup();
    const { load, evict } = run();
    await load(found('old'));
    await evict();
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({ value: 'old', origin: 'cache' });
  });

  it('still allows an expired value to stand in for a source that is down', async () => {
    const { run, clock } = setup();
    const { load, evict } = run();
    await load(found('old'));
    await evict();
    clock.advance(FRESH_MS);
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({
      value: 'old',
      stale: { code: 'UNAVAILABLE' },
    });
    clock.advance(STALE_MS);
    await expectGone({ load });
  });

  it('gives nothing to another run of the process', async () => {
    const { run, shared } = setup();
    await run().load(found('old'));
    expect(shared.values.size).toBe(1);
    await expectGone(run());
  });

  it('gets neither what must stay here nor what that replaces', async () => {
    const { run, shared, clock } = setup();
    const { load, evict } = run();
    await load(found('old'));
    clock.advance(FRESH_MS);
    await load(found('private'));
    expect(shared.values.size).toBe(0);
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({ value: 'private' });
    await evict();
    await expectGone({ load });
  });

  it('can neither be read nor changed nor rearranged from outside', async () => {
    const { run, shared } = setup();
    const { load, evict } = run();
    await load(found('first'), { key: 'a' });
    await load(found('second'), { key: 'b' });
    await evict();
    const [a = '', b = ''] = shared.values.keys();
    expect([...shared.values.values()].join()).not.toMatch(/first|second/);

    const second = shared.values.get(b) ?? '';
    shared.values.set(a, second);
    shared.values.set(b, second.slice(0, -4) + 'AAAA');
    for (const key of ['a', 'b']) {
      expect(await load(failed('UNAVAILABLE'), { key })).toMatchObject({ ok: false });
    }
  });
});

describe.each(['ACCESS_DENIED', 'CHALLENGE_REQUIRED'] as const)('after %s', (code) => {
  /** A value in both stores, expired but good for a source that is down. */
  async function prepared() {
    const { run, shared, clock } = setup();
    const caches = run();
    await caches.load(found('old'));
    clock.advance(FRESH_MS);
    const refuse = () => caches.load(failed(code));
    return { ...caches, run, shared, clock, refuse };
  }

  it('nothing is left in either store', async () => {
    const { refuse, shared, local, load } = await prepared();
    expect(await refuse()).toMatchObject({ ok: false, error: { code } });
    expect(shared.values.size).toBe(0);
    expect(local.stats().entries).toBe(0);
    await expectGone({ load });
  });

  it('an outage that hid the deletion brings nothing back on reconnection', async () => {
    const { refuse, shared, load } = await prepared();
    shared.disconnect();
    await refuse();
    await expectGone({ load });
    shared.reconnect();
    expect(shared.values.size).toBe(1);
    await expectGone({ load });
  });

  it('neither does local eviction, during the outage or later', async () => {
    const { refuse, shared, load, evict } = await prepared();
    shared.disconnect();
    await refuse();
    await evict();
    await expectGone({ load });
    shared.reconnect();
    await evict();
    await expectGone({ load });
  });

  it('neither does a restart, whether or not the deletion arrived', async () => {
    const { refuse, shared, run } = await prepared();
    shared.disconnect();
    await refuse();
    await expectGone(run());
    shared.reconnect();
    await expectGone(run());
  });

  it('neither does a restart after a run that could not reach the store at all', async () => {
    const { shared, run } = await prepared();
    // The run in between is the only one that knows of the refusal, and leaves no trace of it.
    shared.disconnect();
    await run().load(failed(code));
    shared.reconnect();
    await expectGone(run());
  });

  it('neither does a server that restarts from an older snapshot', async () => {
    const { refuse, shared, load } = await prepared();
    const snapshot = shared.snapshot();
    await refuse();
    shared.disconnect();
    shared.reconnect(snapshot);
    expect(shared.values.size).toBe(1);
    await expectGone({ load });
  });

  it('neither does a server that still answers but does not delete', async () => {
    const { refuse, shared, load, evict } = await prepared();
    shared.allowDeletes(false);
    await refuse();
    expect(shared.values.size).toBe(1);
    await evict();
    await expectGone({ load });
    // And the shared store is of use again at once.
    await load(found('new'));
    await evict();
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({ value: 'new' });
  });

  it('neither does an answer that was on its way when the value was deleted', async () => {
    const { shared, store, evict } = await prepared();
    await evict();
    const answer = shared.hold();
    const reading = store.get('k');
    await Promise.resolve();
    const deleting = store.delete('k');
    answer();
    expect(await reading).toBeUndefined();
    await deleting;
  });

  it('nor one asked for while the deletion is not confirmed yet', async () => {
    const { shared, store, evict } = await prepared();
    await evict();
    shared.allowDeletes(false);
    const answer = shared.hold();
    const deleting = [store.delete('k'), store.delete('k')];
    const reading = store.get('k');
    answer();
    expect(await reading).toBeUndefined();
    await Promise.all(deleting);
    expect(await store.get('k')).toBeUndefined();
  });

  it('a caller whose time runs out during the deletion gets no older value', async () => {
    const { shared, load } = await prepared();
    const answer = shared.hold();
    const caller = new AbortController();
    // The value comes from memory, so the held store is first asked to delete it.
    const result = load(failed(code), { signal: caller.signal });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    caller.abort(new DOMException('late', 'TimeoutError'));
    expect(await result).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    answer();
  });

  it('new values are cached as usual, and expire as usual', async () => {
    const { refuse, load, clock, evict } = await prepared();
    await refuse();
    await load(found('new'));
    await evict();
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({ value: 'new', origin: 'cache' });
    clock.advance(FRESH_MS + STALE_MS);
    await expectGone({ load });
  });
});

describe('a refusal of the same source elsewhere', () => {
  /** What callers of the cache do: the count is part of the key, and compared afterwards. */
  const refusable = (load: Run['load']) => {
    let count = 0;
    return {
      refuse: () => {
        count += 1;
      },
      load: (fetch: LoadRequest<string>['fetch']) => {
        const before = count;
        return load(found('unused'), {
          key: `k${String(before)}`,
          withdrawn: () => count !== before,
          fetch,
        });
      },
    };
  };
  const answer = (value: Fetched<string>) => () => Promise.resolve(value);

  it('ends the use of values from before it, fresh or not, but not of later ones', async () => {
    const { run, clock } = setup();
    const { refuse, load } = refusable(run().load);
    await load(answer(found('old')));
    expect(await load(answer(failed('UNAVAILABLE')))).toMatchObject({ value: 'old' });
    refuse();
    expect(await load(answer(failed('UNAVAILABLE')))).toMatchObject({ ok: false });
    await load(answer(found('new')));
    clock.advance(FRESH_MS);
    expect(await load(answer(failed('RATE_LIMITED')))).toMatchObject({
      value: 'new',
      stale: { code: 'RATE_LIMITED' },
    });
  });

  it('keeps a stale value from standing in if it comes while the source is asked', async () => {
    const { run, clock } = setup();
    const { refuse, load } = refusable(run().load);
    await load(answer(found('old')));
    clock.advance(FRESH_MS);
    const outcome = await load(() => {
      refuse();
      return Promise.resolve(failed('UNAVAILABLE'));
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
  });

  it('keeps an answer that was on its way from being used again', async () => {
    const { run } = setup();
    const { load } = run();
    let refused = false;
    // Whoever asked gets it. The key stays the same here, so only the check can prevent its return.
    const outcome = await load(found('unused'), {
      withdrawn: () => refused,
      fetch: () => {
        refused = true;
        return Promise.resolve(found('late'));
      },
    });
    expect(outcome).toMatchObject({ ok: true, value: 'late' });
    await expectGone({ load });
  });
});

describe('interrupted writes', () => {
  it('leave an older value behind that expires as it would have', async () => {
    const { run, shared, clock } = setup();
    const { load, evict } = run();
    await load(found('old'));
    clock.advance(FRESH_MS);
    shared.disconnect();
    await load(found('new'));
    expect(await load(failed('UNAVAILABLE'))).toMatchObject({ value: 'new', origin: 'cache' });
    await evict();
    await expectGone({ load });
    shared.reconnect();
    await expectGone({ load });
  });
});

/** A small deterministic generator, so that a failure can be repeated. */
function generator(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 16) % below;
  };
}

it('never returns a withdrawn value, whatever happens in between', async () => {
  let served = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const next = generator(seed);
    const { run, shared, clock } = setup();
    let current = run();
    let snapshot = shared.snapshot();
    let version = 0;
    /** Values up to this one have been withdrawn. */
    let withdrawn = 0;
    const steps: (() => unknown)[] = [
      () => {
        version += 1;
        return current.load(found(String(version)));
      },
      async () => {
        const last = version;
        const result = await current.load(failed('ACCESS_DENIED'));
        // Otherwise a current value was found and the source was not asked.
        if (!result.ok) withdrawn = last;
      },
      () => {
        shared.disconnect();
      },
      () => {
        shared.reconnect(next(2) === 0 ? snapshot : undefined);
      },
      () => {
        snapshot = shared.snapshot();
      },
      () => {
        shared.allowDeletes(next(2) === 0);
      },
      () => current.evict(),
      () => {
        current = run();
      },
      () => {
        clock.advance(next(FRESH_MS));
      },
    ];
    for (let step = 0; step < 60; step += 1) {
      await steps[next(steps.length)]?.();
      const result = await current.load(failed('UNAVAILABLE'));
      if (!result.ok) continue;
      served += 1;
      expect(Number(result.value), `seed ${String(seed)}, step ${String(step)}`).toBeGreaterThan(
        withdrawn,
      );
    }
  }
  // Or the test would prove nothing.
  expect(served).toBeGreaterThan(1000);
});

it('keeps no record of deletions, however many there are', async () => {
  const { shared, run } = setup();
  const { store, local } = run();
  shared.disconnect();
  await Promise.all(Array.from({ length: 1000 }, (_, index) => store.delete(`k${String(index)}`)));
  expect(local.stats()).toMatchObject({ entries: 0, bytes: 0 });
  expect(shared.values.size).toBe(0);
});
