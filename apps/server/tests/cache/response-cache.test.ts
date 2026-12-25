import { createFakeClock, FAKE_EPOCH } from '@trickster/provider-testing';
import { describe, expect, it, vi } from 'vitest';
import {
  createResponseCache,
  type Fetched,
  type LoadRequest,
} from '../../src/application/cache/response-cache.js';
import { failure } from '../../src/application/execution/failure.js';
import type { ExecutionErrorCode } from '../../src/application/execution/provider-executor.js';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { createTieredStore } from '../../src/infrastructure/cache/tiered-store.js';

const failed = (code: ExecutionErrorCode): Fetched<string> => ({ ok: false, error: failure(code) });
const found = (value: string): Fetched<string> => ({ ok: true, value });

function setup({ random = () => 0 }: { random?: () => number } = {}) {
  const clock = createFakeClock();
  const memory = () => createMemoryStore({ clock, maxBytes: 1_000_000, maxEntries: 10 });
  const [local, shared] = [memory(), memory()];
  let reachable = true;
  const store = createTieredStore(local, {
    get: (key) => (reachable ? shared.get(key) : Promise.resolve(undefined)),
    set: (...entry) => (reachable ? shared.set(...entry) : Promise.resolve()),
  });
  const cache = createResponseCache<string>({
    store,
    maxAgeMs: 1500,
    clock,
    random,
    encode: (value) => (value === 'secret' ? undefined : JSON.stringify(value)),
    decode: (stored) => (typeof stored === 'string' ? stored : undefined),
  });
  const load = (fetch: LoadRequest<string>['fetch'], options: Partial<LoadRequest<string>> = {}) =>
    cache.load({
      key: 'k',
      signal: new AbortController().signal,
      lifetime: () => ({ freshMs: 1000, staleMs: 500 }),
      fetch,
      ...options,
    });
  const reach = (value: boolean) => {
    reachable = value;
  };
  return { clock, local, shared, reach, load };
}

/** A fetch that ends when the test says so. */
function pending() {
  let finish: (result: Fetched<string>) => void = () => undefined;
  let signal: AbortSignal | undefined;
  const fetch = vi.fn((own: AbortSignal) => {
    signal = own;
    return new Promise<Fetched<string>>((resolve) => {
      finish = resolve;
    });
  });
  return {
    fetch,
    finish: (result: Fetched<string>) => {
      finish(result);
    },
    called: () =>
      vi.waitFor(() => {
        expect(fetch).toHaveBeenCalled();
      }),
    aborted: () => signal?.aborted,
  };
}

describe('response cache', () => {
  it('asks once while the value is current', async () => {
    const { load, clock } = setup();
    const fetch = vi.fn(() => Promise.resolve(found('one')));
    await expect(load(fetch)).resolves.toEqual({
      ok: true,
      value: 'one',
      origin: 'source',
      coalesced: false,
    });
    clock.advance(999);
    await expect(load(fetch)).resolves.toMatchObject({ value: 'one', origin: 'cache' });
    clock.advance(1);
    await expect(load(fetch)).resolves.toMatchObject({ origin: 'source' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('brings the expiry forward by at most a tenth', async () => {
    const { load, clock, local } = setup({ random: () => 0.999_999 });
    await load(() => Promise.resolve(found('one')));
    await expect(local.get('k')).resolves.toContain(`"freshUntil":${String(FAKE_EPOCH + 901)}`);
    clock.advance(901);
    await expect(load(() => Promise.resolve(found('two')))).resolves.toMatchObject({
      value: 'two',
    });
  });

  it.each(['RATE_LIMITED', 'TIMEOUT', 'UNAVAILABLE'] as const)(
    'falls back to an expired value on %s, says so, and gives it up in time',
    async (code) => {
      const { load, clock } = setup();
      await load(() => Promise.resolve(found('old')));
      clock.advance(1000);
      await expect(load(() => Promise.resolve(failed(code)))).resolves.toMatchObject({
        ok: true,
        value: 'old',
        stale: { code },
      });
      clock.advance(500);
      await expect(load(() => Promise.resolve(failed(code)))).resolves.toMatchObject({
        ok: false,
        error: { code },
      });
    },
  );

  it.each(['ACCESS_DENIED', 'CHALLENGE_REQUIRED', 'INVALID_OUTPUT', 'PROVIDER_STOPPED'] as const)(
    'does not hide %s behind an expired value',
    async (code) => {
      const { load, clock } = setup();
      await load(() => Promise.resolve(found('old')));
      clock.advance(1000);
      await expect(load(() => Promise.resolve(failed(code)))).resolves.toMatchObject({
        ok: false,
        error: { code },
      });
    },
  );

  it.each(['ACCESS_DENIED', 'CHALLENGE_REQUIRED'] as const)(
    'forgets the expired value on %s, for later failures too',
    async (code) => {
      const { load, clock } = setup();
      await load(() => Promise.resolve(found('old')));
      clock.advance(1000);
      await load(() => Promise.resolve(failed(code)));
      await expect(load(() => Promise.resolve(failed('UNAVAILABLE')))).resolves.toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE' },
      });
    },
  );

  it('does not bring back a withdrawn value that a shared store kept during an outage', async () => {
    const { load, clock, shared, reach } = setup();
    // As after a restart: only the shared store has it.
    const now = clock.now();
    const entry = { storedAt: now, freshUntil: now + 1000, value: 'old' };
    await shared.set('k', JSON.stringify(entry), 1500);
    reach(false);
    await load(() => Promise.resolve(failed('ACCESS_DENIED')));
    reach(true);
    for (const wait of [0, 1000, 499]) {
      clock.advance(wait);
      await expect(load(() => Promise.resolve(failed('UNAVAILABLE')))).resolves.toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE' },
      });
    }
    await expect(load(() => Promise.resolve(found('new')))).resolves.toMatchObject({
      value: 'new',
    });
    await expect(load(() => Promise.resolve(found('x')))).resolves.toMatchObject({ value: 'new' });
  });

  it('does not fall back to a value that became too old during the request', async () => {
    const { load, clock } = setup();
    await load(() => Promise.resolve(found('old')));
    clock.advance(1499);
    const fetch = () => {
      clock.advance(1);
      return Promise.resolve(failed('UNAVAILABLE'));
    };
    await expect(load(fetch)).resolves.toMatchObject({ ok: false });
  });

  it('applies the current lifetime to values stored under another one', async () => {
    const { load, clock } = setup();
    const fetch = () => Promise.resolve(failed('UNAVAILABLE'));
    const lifetime = (freshMs: number, staleMs: number) => ({
      lifetime: () => ({ freshMs, staleMs }),
    });
    await load(() => Promise.resolve(found('old')));
    clock.advance(100);
    await expect(load(fetch, lifetime(0, 500))).resolves.toMatchObject({ ok: false });
    await expect(load(fetch, lifetime(100, 0))).resolves.toMatchObject({ ok: false });
    await expect(load(fetch, lifetime(100, 500))).resolves.toHaveProperty('stale');
    await expect(load(fetch, lifetime(5000, 0))).resolves.toMatchObject({ origin: 'cache' });
    clock.advance(900);
    await expect(load(fetch, lifetime(5000, 0))).resolves.toMatchObject({ ok: false });
  });

  it('caches neither failures, nor refused values, nor values without a lifetime', async () => {
    const { load, local } = setup();
    await load(() => Promise.resolve(failed('UNAVAILABLE')));
    await load(() => Promise.resolve(found('secret')));
    await load(() => Promise.resolve(found('x')), { lifetime: () => ({ freshMs: 0, staleMs: 9 }) });
    expect(local.stats().entries).toBe(0);
    // Only a mark that there is no value any more, not the error.
    await load(() => Promise.resolve(failed('ACCESS_DENIED')));
    await expect(local.get('k')).resolves.toBe('{}');
  });

  it.each([
    'not json',
    'null',
    '{"value":1,"storedAt":9e15,"freshUntil":9e15}',
    '{"value":"x","freshUntil":9e15}',
    '{"value":"x"}',
  ])('treats the stored text %s as a miss', async (text) => {
    const { load, local } = setup();
    await local.set('k', text, 1000);
    await expect(load(() => Promise.resolve(found('new')))).resolves.toMatchObject({
      value: 'new',
      origin: 'source',
    });
  });

  it('answers a stampede with one request', async () => {
    const { load } = setup();
    const source = pending();
    const all = Array.from({ length: 50 }, () => load(source.fetch));
    await source.called();
    source.finish(found('one'));
    const results = await Promise.all(all);
    expect(source.fetch).toHaveBeenCalledTimes(1);
    expect(results.filter(({ coalesced }) => coalesced)).toHaveLength(49);
    expect(results.every((result) => result.ok && result.value === 'one')).toBe(true);
  });

  it('keeps different keys apart', async () => {
    const { load } = setup();
    const results = await Promise.all([
      load(() => Promise.resolve(found('one')), { key: 'a' }),
      load(() => Promise.resolve(found('two')), { key: 'b' }),
    ]);
    expect(results).toMatchObject([{ value: 'one' }, { value: 'two' }]);
  });

  it('goes on for the others when one caller leaves', async () => {
    const { load } = setup();
    const source = pending();
    const [first, second] = [new AbortController(), new AbortController()];
    const leaving = load(source.fetch, { signal: first.signal });
    const staying = load(source.fetch, { signal: second.signal });
    await source.called();
    first.abort();
    await expect(leaving).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
    expect(source.aborted()).toBe(false);
    source.finish(found('one'));
    await expect(staying).resolves.toMatchObject({ ok: true, value: 'one' });
  });

  it('calls off the request when the last caller leaves, and starts anew for the next', async () => {
    const { load, local } = setup();
    const source = pending();
    const callers = [new AbortController(), new AbortController()];
    const all = callers.map(({ signal }) => load(source.fetch, { signal }));
    await source.called();
    for (const caller of callers) caller.abort();
    await Promise.all(all);
    expect(source.aborted()).toBe(true);
    await expect(load(() => Promise.resolve(found('new')))).resolves.toMatchObject({
      value: 'new',
      coalesced: false,
    });
    source.finish(failed('CANCELLED'));
    expect(local.stats().entries).toBe(1);
  });

  it('gives a caller whose time is up the expired value', async () => {
    const { load, clock } = setup();
    await load(() => Promise.resolve(found('old')));
    clock.advance(1000);
    const source = pending();
    const caller = new AbortController();
    const result = load(source.fetch, { signal: caller.signal });
    await source.called();
    caller.abort(new DOMException('late', 'TimeoutError'));
    await expect(result).resolves.toMatchObject({ value: 'old', stale: { code: 'TIMEOUT' } });
  });

  it('does not start for a caller that has already left', async () => {
    const { load } = setup();
    const fetch = vi.fn(() => Promise.resolve(found('one')));
    await expect(load(fetch, { signal: AbortSignal.abort() })).resolves.toMatchObject({
      error: { code: 'CANCELLED' },
    });
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a fetch that throws as an internal failure', async () => {
    const { load } = setup();
    await expect(load(() => Promise.reject(new Error('boom')))).resolves.toMatchObject({
      error: { code: 'INTERNAL' },
    });
  });
});
