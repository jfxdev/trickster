import { createFakeClock, createFakeLogger } from '@trickster/provider-testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { createRedisStore, type RedisStore } from '../../src/infrastructure/cache/redis-store.js';
import { createTieredStore } from '../../src/infrastructure/cache/tiered-store.js';
import { startFakeRedis } from '../support/fake-redis.js';

describe('memory store', () => {
  const store = (limits: { maxBytes?: number; maxEntries?: number } = {}) => {
    const clock = createFakeClock();
    return {
      clock,
      cache: createMemoryStore({ clock, maxBytes: 1_000_000, maxEntries: 100, ...limits }),
    };
  };

  it('returns a value until it expires', async () => {
    const { cache, clock } = store();
    await cache.set('a', 'one', 1000);
    clock.advance(999);
    await expect(cache.get('a')).resolves.toBe('one');
    clock.advance(1);
    await expect(cache.get('a')).resolves.toBeUndefined();
    expect(cache.stats()).toEqual({ entries: 0, bytes: 0, evictions: 0 });
  });

  it('replaces and deletes values and keeps count of their size', async () => {
    const { cache } = store();
    await cache.set('a', 'x'.repeat(100), 1000);
    await cache.set('a', 'x', 1000);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 2 * 2 + 256 });
    await cache.delete('a');
    await cache.delete('a');
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('evicts what has not been used for longest', async () => {
    const { cache } = store({ maxEntries: 2 });
    await cache.set('a', '1', 1000);
    await cache.set('b', '2', 1000);
    await cache.get('a');
    await cache.set('c', '3', 1000);
    await expect(cache.get('b')).resolves.toBeUndefined();
    await expect(cache.get('a')).resolves.toBe('1');
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1 });
  });

  it('never exceeds its byte budget', async () => {
    const maxBytes = 20_000;
    const { cache } = store({ maxBytes });
    for (let index = 0; index < 100; index += 1) {
      await cache.set(`k${String(index)}`, 'x'.repeat(index * 10), 1000);
      expect(cache.stats().bytes).toBeLessThanOrEqual(maxBytes);
    }
    expect(cache.stats().evictions).toBeGreaterThan(0);
    await expect(cache.get('k99')).resolves.toHaveLength(990);
  });

  it('drops expired values before current ones', async () => {
    const { cache, clock } = store({ maxEntries: 2 });
    await cache.set('current', '1', 5000);
    await cache.set('expired', '2', 10);
    clock.advance(10);
    await cache.set('new', '3', 1000);
    await expect(cache.get('current')).resolves.toBe('1');
    expect(cache.stats().evictions).toBe(0);
  });

  it('refuses values that are too large or already expired', async () => {
    const { cache } = store({ maxBytes: 8000 });
    await cache.set('kept', '1', 1000);
    await cache.set('large', 'x'.repeat(600), 1000);
    await cache.set('expired', 'x', 0);
    await cache.set('invalid', 'x', Number.NaN);
    expect(cache.stats()).toMatchObject({ entries: 1, evictions: 0 });
  });
});

describe('redis store', () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function connect(settings: { timeoutMs?: number } = {}) {
    const server = await startFakeRedis();
    const logger = createFakeLogger();
    const onUnavailable = vi.fn();
    const redis = createRedisStore({ url: server.url, logger, onUnavailable, ...settings });
    cleanups.push(redis.close, server.stop);
    await vi.waitFor(() => {
      expect(logger.entries.map(({ message }) => message)).toContain('redis cache connected');
    });
    return { server, logger, onUnavailable, redis };
  }

  const roundTrip = async (redis: RedisStore) => {
    await redis.set('a', 'über "1"', 1500.7);
    return redis.get('a');
  };

  it('stores values with a prefix and an expiry', async () => {
    const { server, redis, onUnavailable } = await connect();
    await expect(roundTrip(redis)).resolves.toBe('über "1"');
    await expect(redis.get('missing')).resolves.toBeUndefined();
    expect(server.commands).toContainEqual(['SET', 'trickster:a', 'über "1"', 'PX', '1500']);
    await redis.delete('a');
    await expect(redis.get('a')).resolves.toBeUndefined();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('ignores values that are too large, and writes none', async () => {
    const { server, redis } = await connect({ timeoutMs: 5000 });
    const large = 'x'.repeat(8 * 1024 * 1024 + 1);
    server.values.set('trickster:big', large);
    await expect(redis.get('big')).resolves.toBeUndefined();
    await redis.set('b', large, 1000);
    await redis.set('c', 'x', 0.5);
    expect([...server.values.keys()]).toEqual(['trickster:big']);
  });

  it('does not wait for a server that has stopped answering', async () => {
    const { server, redis, onUnavailable } = await connect({ timeoutMs: 50 });
    server.silence();
    await expect(roundTrip(redis)).resolves.toBeUndefined();
    expect(onUnavailable).toHaveBeenCalledTimes(2);
  });

  it('treats an error of the server as a miss', async () => {
    const { server, redis, onUnavailable } = await connect();
    server.refuse();
    await expect(roundTrip(redis)).resolves.toBeUndefined();
    expect(onUnavailable).toHaveBeenCalledTimes(2);
  });

  it('answers at once during an outage, reports it once and reconnects', async () => {
    const { server, redis, logger, onUnavailable } = await connect();
    await server.stop();
    await vi.waitFor(() => {
      expect(logger.entries.at(-1)?.message).toContain('redis is unavailable');
    });
    await expect(roundTrip(redis)).resolves.toBeUndefined();
    expect(onUnavailable).toHaveBeenCalledTimes(2);

    const again = await startFakeRedis({ port: server.port });
    cleanups.push(again.stop);
    await vi.waitFor(
      () => {
        expect(logger.entries.at(-1)?.message).toBe('redis cache connected');
      },
      { timeout: 10_000 },
    );
    await expect(roundTrip(redis)).resolves.toBe('über "1"');
    const warnings = logger.entries.filter(({ level }) => level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(logger.entries)).not.toMatch(/hunter2|127\.0\.0\.1/);
  });

  it('names the reason when the server rejects the password, and nothing else', async () => {
    const server = await startFakeRedis({ rejectsPassword: true });
    const logger = createFakeLogger();
    const redis = createRedisStore({ url: server.url, logger });
    cleanups.push(redis.close, server.stop);
    await vi.waitFor(() => {
      expect(logger.entries).toHaveLength(1);
    });
    expect(logger.entries[0]).toMatchObject({ level: 'warn', fields: { reason: 'WRONGPASS' } });
    expect(JSON.stringify(logger.entries)).not.toContain('hunter2');
    await expect(roundTrip(redis)).resolves.toBeUndefined();
  });

  it('starts without a server and can be closed', async () => {
    const server = await startFakeRedis();
    await server.stop();
    const redis = createRedisStore({ url: server.url, logger: createFakeLogger() });
    await expect(roundTrip(redis)).resolves.toBeUndefined();
    redis.close();
    redis.close();
    await expect(redis.get('a')).resolves.toBeUndefined();
  });
});

describe('tiered store', () => {
  it('writes to both, reads locally first and survives the loss of either', async () => {
    const clock = createFakeClock();
    const create = () => createMemoryStore({ clock, maxBytes: 100_000, maxEntries: 10 });
    const [local, shared] = [create(), create()];
    const store = createTieredStore(local, shared);
    await store.set('a', '1', 1000);
    await expect(shared.get('a')).resolves.toBe('1');
    await shared.delete('a');
    await expect(store.get('a')).resolves.toBe('1');
    await store.set('b', '2', 1000);
    await local.delete('b');
    await expect(store.get('b')).resolves.toBe('2');
    await store.delete('b');
    await expect(store.get('b')).resolves.toBeUndefined();
  });
});
