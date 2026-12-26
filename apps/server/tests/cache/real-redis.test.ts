import { createClient } from '@redis/client';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResponseCache, type Fetched } from '../../src/application/cache/response-cache.js';
import { failure } from '../../src/application/execution/failure.js';
import { createRefusalLog } from '../../src/application/execution/refusals.js';
import { createRedisStore } from '../../src/infrastructure/cache/redis-store.js';
import { startCaches } from '../support/shared-store.js';

/** A server whose connections this test may cut, such as `redis://127.0.0.1:6379`. Optional. */
const url = process.env['TRICKSTARR_TEST_REDIS_URL'];

const SHARED = { shareable: () => true };

describe.skipIf(url === undefined)('with a real Redis server', () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function start() {
    const redis = createRedisStore({ url: url ?? '', logger: createFakeLogger() });
    cleanups.push(redis.close);
    await vi.waitFor(() => {
      expect(redis.session()).toBe(1);
    });
    return { redis, ...startCaches(redis) };
  }

  it('finds what was evicted, but nothing deleted and nothing from before a reconnection', async () => {
    const { redis, store, evict } = await start();
    await store.set('kept', 'one', 60_000, SHARED);
    await store.set('deleted', 'two', 60_000, SHARED);
    await store.delete('deleted');
    await evict();
    expect(await store.get('kept')).toBe('one');
    expect(await store.get('deleted')).toBeUndefined();

    const admin = createClient({ url: url ?? '' });
    await admin.connect();
    cleanups.push(() => admin.close());
    await admin.sendCommand(['CLIENT', 'KILL', 'TYPE', 'normal', 'SKIPME', 'yes']);
    await vi.waitFor(
      () => {
        expect(redis.session()).toBe(2);
      },
      { timeout: 5000 },
    );
    expect(await store.get('kept')).toBeUndefined();
    await store.set('kept', 'three', 60_000, SHARED);
    await evict();
    expect(await store.get('kept')).toBe('three');
  });

  it('uses nothing from before a refusal, although Redis still has it', async () => {
    const { store, evict } = await start();
    const refusals = createRefusalLog();
    const cache = createResponseCache<string>({
      store,
      clock: { now: () => Date.now() },
      random: () => 0,
      encode: (value) => ({ text: JSON.stringify(value), ...SHARED }),
      decode: (stored) => (typeof stored === 'string' ? stored : undefined),
    });
    const load = (fetched: Fetched<string>) => {
      const count = refusals.count('source');
      return cache.load({
        key: `page:${String(count)}`,
        signal: new AbortController().signal,
        lifetime: () => ({ freshMs: 60_000, staleMs: 60_000 }),
        withdrawn: () => refusals.count('source') !== count,
        fetch: () => Promise.resolve(fetched),
      });
    };
    const down: Fetched<string> = { ok: false, error: failure('UNAVAILABLE') };
    await load({ ok: true, value: 'old' });
    await evict();
    expect(await load(down)).toMatchObject({ value: 'old', origin: 'cache' });
    await evict();

    refusals.record('source');
    expect(await load(down)).toMatchObject({ ok: false });
    // It is still there, under the name it had.
    expect(await store.get('page:0')).toContain('old');
    await load({ ok: true, value: 'new' });
    await evict();
    expect(await load(down)).toMatchObject({ value: 'new', origin: 'cache' });
  });

  it('gives nothing to another run, and leaves nothing behind for good', async () => {
    const first = await start();
    await first.store.set('k', 'one', 60_000, SHARED);
    const second = await start();
    expect(await second.store.get('k')).toBeUndefined();

    await first.store.set('short', 'one', 50, SHARED);
    await first.evict();
    await vi.waitFor(async () => {
      expect(await first.store.get('short')).toBeUndefined();
    });
  });
});
