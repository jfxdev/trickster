import { createFakeClock } from '@trickstarr/provider-testing';
import { ProviderError, releaseRef, searchQuerySchema } from '@trickstarr/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { after, fakeRelease, type FakeProvider } from '../../../../tests/support/fake-executor.js';
import { createHarness, MOVIE, names, page, paged } from '../support/search.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const policy = (searchTtlSeconds: number, emptyTtlSeconds = 86_400, healthTtlSeconds = 86_400) => ({
  cachePolicy: { searchTtlSeconds, emptyTtlSeconds, healthTtlSeconds },
});
const one = (
  manifest: FakeProvider['manifest'] = {},
  search = () => page(['x']),
): FakeProvider => ({
  manifest: { id: 'a', ...policy(86_400), ...manifest },
  search,
});
const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

describe('caching search pages', () => {
  it.each<[string, FakeProvider, number]>([
    ['five minutes', one(), 300],
    ['what the provider asks for, if that is less', one(policy(60)), 60],
    ['30 seconds when nothing was found', one({}, () => page([])), 30],
  ])('keeps them for %s', async (_name, provider, seconds) => {
    const { search, executor, counts } = createHarness({ providers: [provider] });
    await search();
    await wait(seconds - 1);
    await search();
    expect(executor.calls).toHaveLength(1);
    await wait(1);
    await search();
    expect(executor.calls).toHaveLength(2);
    expect(counts()).toMatchObject({ 'cache/search/a/hit': 1, 'cache/search/a/miss': 2 });
  });

  it('does not keep them if the provider or the operator is against it', async () => {
    for (const options of [
      { providers: [one(policy(0))] },
      { providers: [one()], cache: { searchTtlSeconds: 0 } },
    ]) {
      const { search, executor } = createHarness(options);
      await search();
      await search();
      expect(executor.calls).toHaveLength(2);
    }
  });

  it('separates providers, versions, configurations, queries and languages', async () => {
    const store = createMemoryStore({ clock: createFakeClock(), maxBytes: 1e7, maxEntries: 100 });
    const capabilities = {
      transports: ['http' as const],
      pagination: { mode: 'none' as const },
      searchFields: ['language' as const],
    };
    const run = async (
      manifest: FakeProvider['manifest'],
      { scope = 's', query = {} }: { scope?: string; query?: object } = {},
    ) => {
      const provider = one({ capabilities, ...manifest });
      const id = manifest?.id ?? 'a';
      const { search, executor } = createHarness({
        providers: [provider],
        store,
        scopes: { [id]: scope },
      });
      await search({ query: { ...MOVIE, ...query } });
      return executor.calls.length;
    };
    await expect(run({})).resolves.toBe(1);
    await expect(run({})).resolves.toBe(0);
    await expect(run({ id: 'b' })).resolves.toBe(1);
    await expect(run({ version: '1.0.1' })).resolves.toBe(1);
    await expect(run({}, { scope: 'other' })).resolves.toBe(1);
    await expect(run({}, { query: { title: 'other' } })).resolves.toBe(1);
    await expect(run({}, { query: { language: 'pt-BR' } })).resolves.toBe(1);
    await expect(run({}, { query: { language: 'pt-PT' } })).resolves.toBe(1);
    await expect(run({}, { query: { language: 'pt-BR' } })).resolves.toBe(0);
  });

  it('serves and labels an expired page while the source fails, for a limited time', async () => {
    let healthy = true;
    const { search, counts } = createHarness({
      providers: [
        one({}, () => {
          if (healthy) return page(['x']);
          throw new ProviderError('UNAVAILABLE', 'down');
        }),
      ],
    });
    await search();
    healthy = false;
    await wait(300);
    const response = await search();
    expect(names(response)).toEqual(['x']);
    expect(response).toMatchObject({
      stale: true,
      partial: true,
      items: [{ stale: true }],
      providers: [{ status: 'stale', error: { code: 'UNAVAILABLE' }, releases: 1 }],
    });
    expect(counts()['cache/search/a/stale']).toBe(1);
    await wait(600);
    await expect(search()).resolves.toMatchObject({ items: [], stale: false });
  });

  it.each(['search', 'resolve', 'health'] as const)(
    'serves no page from before a refusal of the source to a %s, even for another query',
    async (operation) => {
      let code: 'ACCESS_DENIED' | 'RATE_LIMITED' | undefined;
      const answer = <T>(value: T) => {
        if (code !== undefined) throw new ProviderError(code, 'no');
        return value;
      };
      const { search, calls, counts } = createHarness({
        providers: [
          {
            ...one({}, () => answer(page(['x']))),
            resolve: () => answer(null),
            health: () => answer(null),
          },
        ],
      });
      await search();
      await wait(300);
      code = 'ACCESS_DENIED';
      const { signal } = new AbortController();
      const provider = { id: 'a', version: '1.0.0' };
      if (operation === 'search') await search({ query: { ...MOVIE, title: 'other' } });
      if (operation === 'resolve') await calls.resolve(provider, releaseRef('x'), signal);
      if (operation === 'health') await calls.health(provider, signal);

      // A source in cooldown may answer with another code.
      code = 'RATE_LIMITED';
      expect(await search()).toMatchObject({
        items: [],
        providers: [{ status: 'failed', error: { code: 'RATE_LIMITED' } }],
      });
      expect(counts()['cache/search/a/stale'] ?? 0).toBe(0);
    },
  );

  describe('around a refusal', () => {
    const denied = () => {
      throw new ProviderError('ACCESS_DENIED', 'no');
    };
    const A = { id: 'a', version: '1.0.0' };
    const { signal } = new AbortController();

    it('withdraws pages that are still fresh, for good', async () => {
      const { search, calls, executor } = createHarness({
        providers: [{ ...one(), health: denied }],
      });
      await search();
      await search();
      expect(executor.calls).toHaveLength(1);
      await calls.health(A, signal);
      await search();
      expect(executor.calls).toHaveLength(3);
      // What the source says from now on is kept again.
      await search();
      expect(executor.calls).toHaveLength(3);
    });

    it('leaves the pages of other sources alone', async () => {
      const { search, calls, executor } = createHarness({
        providers: [{ ...one(), health: denied }, { ...one({ id: 'b' }) }],
      });
      await search();
      await calls.health(A, signal);
      await search();
      expect(executor.calls.map(({ id }) => id)).toEqual(['a', 'b', 'a', 'a']);
    });

    it('neither keeps nor shares a page that was on its way', async () => {
      const { search, calls, executor } = createHarness({
        providers: [
          { manifest: { id: 'a' }, search: () => after(100, () => page(['x'])), health: denied },
        ],
      });
      const running = search();
      await vi.advanceTimersByTimeAsync(10);
      await calls.health(A, signal);
      const later = search();
      await vi.advanceTimersByTimeAsync(10);
      // The later search does not wait for an answer that has been withdrawn.
      const searches = () => executor.calls.filter(({ request }) => request.operation === 'search');
      expect(searches()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(100);
      // Whoever asked before still gets it.
      expect((await Promise.all([running, later])).map(names)).toEqual([['x'], ['x']]);
      await search();
      expect(searches()).toHaveLength(2);
    });

    it('also withdraws what the source said about its health', async () => {
      const { calls, health, executor } = createHarness({
        providers: [
          {
            ...one({}, denied),
            health: () => ({ status: 'healthy', checkedAt: Date.now() }),
          },
        ],
      });
      await health.check('a', signal);
      await health.check('a', signal);
      expect(executor.calls).toHaveLength(1);
      await calls.search(A, searchQuerySchema.parse(MOVIE), signal);
      await health.check('a', signal);
      expect(executor.calls.map(({ request }) => request.operation)).toEqual([
        'health',
        'search',
        'health',
      ]);
    });
  });

  it('does not answer for a provider that has left service', async () => {
    const { search, health, executor } = createHarness({
      providers: [one(), paged('b', 3, 1)],
    });
    const { signal } = new AbortController();
    const query = { ...MOVIE, pageSize: 2 };
    const before = await search({ query });
    expect(names(before)).toEqual(['x', 'b0']);
    await health.check('a', signal);
    const { length } = executor.calls;

    await executor.drain('a', 0);
    const after = await search({ query });
    expect(names(after)).toEqual(['b0', 'b1']);
    expect(after).toMatchObject({
      partial: true,
      providers: [
        { provider: { id: 'a' }, status: 'failed', error: { code: 'PROVIDER_STOPPED' } },
        { provider: { id: 'b' }, status: 'ok' },
      ],
    });
    await expect(health.check('a', signal)).resolves.toMatchObject({
      ok: false,
      error: { code: 'PROVIDER_STOPPED' },
    });
    expect(executor.calls.slice(length).filter(({ id }) => id === 'a')).toEqual([]);
    // The others can still be continued with a cursor from before.
    const { nextCursor = '' } = before;
    expect(names(await search({ query, cursor: nextCursor }))).toEqual(['b1', 'b2']);
  });

  it('does not keep pages with signed URLs or credentials', async () => {
    const release = fakeRelease('x', {
      attributes: { artworkUrl: 'https://cdn.example/a.jpg?X-Amz-Signature=abc' },
    });
    const get = createHarness({ providers: [one({}, () => ({ items: [release] }))] });
    await get.search();
    await get.search();
    expect(get.executor.calls).toHaveLength(2);

    const cursors = createHarness({
      providers: [
        one(
          {
            capabilities: {
              transports: ['http'],
              pagination: { mode: 'cursor', maxPageSize: 1 },
              searchFields: [],
            },
          },
          () => page(['x'], 'page=2&token=abc'),
        ),
      ],
    });
    await cursors.search({ query: { ...MOVIE, pageSize: 1 } });
    await cursors.search({ query: { ...MOVIE, pageSize: 1 } });
    expect(cursors.executor.calls).toHaveLength(2);
  });

  it('works without a working store, and ignores damaged entries', async () => {
    const none = {
      get: () => Promise.resolve(undefined),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const damaged = {
      ...none,
      get: () =>
        Promise.resolve(
          '{"storedAt":9e15,"freshUntil":9e15,"value":{"page":{"items":[{}]},"bytes":1}}',
        ),
    };
    const empty = {
      ...none,
      get: () => Promise.resolve('{"storedAt":9e15,"freshUntil":9e15,"value":null}'),
    };
    for (const store of [none, damaged, empty]) {
      const { search } = createHarness({ providers: [one()], store });
      expect(names(await search())).toEqual(['x']);
    }
  });
});

describe('provider health', () => {
  const signal = new AbortController().signal;

  it('asks at most once in 30 seconds', async () => {
    const { health, executor, counts } = createHarness({ providers: [one()] });
    await expect(health.check('a', signal)).resolves.toMatchObject({
      ok: true,
      value: { status: 'healthy' },
    });
    await wait(29);
    await health.check('a', signal);
    expect(executor.calls).toHaveLength(1);
    await wait(1);
    await health.check('a', signal);
    expect(executor.calls).toHaveLength(2);
    expect(counts()).toMatchObject({ 'cache/health/a/hit': 1, 'provider-call/health/a/ok': 2 });
  });

  it('does not keep a message that seems to contain a credential', async () => {
    const message = 'Checked https://source.example/feed?passkey=0123456789abcdef';
    const { health, executor } = createHarness({
      providers: [
        { manifest: { id: 'a' }, health: () => ({ status: 'healthy', checkedAt: 0, message }) },
      ],
    });
    for (let index = 0; index < 2; index += 1) {
      await expect(health.check('a', signal)).resolves.toMatchObject({ value: { message } });
    }
    expect(executor.calls).toHaveLength(2);
  });

  it('returns failures without keeping them', async () => {
    const { health, executor } = createHarness({
      providers: [
        {
          manifest: { id: 'a' },
          health: () => {
            throw new ProviderError('UNAVAILABLE', 'x', { retry: { retryAfterMs: 5 } });
          },
        },
        { manifest: { id: 'off' }, enabled: false },
      ],
    });
    for (let index = 0; index < 2; index += 1) {
      await expect(health.check('a', signal)).resolves.toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE', retry: { retryAfterMs: 5 } },
      });
    }
    expect(executor.calls).toHaveLength(2);
    await expect(health.check('off', signal)).resolves.toMatchObject({
      error: { code: 'PROVIDER_DISABLED' },
    });
    await expect(health.check('nobody', signal)).rejects.toMatchObject({
      code: 'UNKNOWN_PROVIDER',
    });
  });
});
