import { ProviderError, type ProviderErrorCode, type SearchQuery } from '@trickster/sdk';
import type { SearchRequest } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  after,
  fakeRelease,
  hang,
  untilEnded,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';
import { createHarness, MOVIE, names, page, refs } from '../support/search.js';

const HASH = 'a'.repeat(40);
const provider = (id: string, list: readonly string[], more: FakeProvider = {}): FakeProvider => ({
  search: () => page(list),
  ...more,
  manifest: { id, ...more.manifest },
});
const failing = (id: string, code: ProviderErrorCode): FakeProvider => ({
  manifest: { id },
  search: () => {
    throw new ProviderError(code, 'secret detail');
  },
});
const queryOf = (request: { operation: string; query?: SearchQuery } | undefined) => request?.query;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets time pass until the work is done. */
async function settle<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const finished = work.finally(() => {
    done = true;
  });
  finished.catch(() => undefined);
  for (let second = 0; second < 200; second += 1) {
    await vi.advanceTimersByTimeAsync(1000);
    if (done as boolean) break;
  }
  return finished;
}

describe('queries for a series', () => {
  it('reach a provider with the fields it declares; the rest is applied afterwards', async () => {
    const series = (id: string, searchFields: ('season' | 'episode')[]): FakeProvider => ({
      manifest: {
        id,
        categories: ['series'],
        capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields },
      },
      search: () => ({
        items: [1, 2].map((season) => ({
          ...fakeRelease(`${id}:${String(season)}`, {
            attributes: { season, episode: 3 },
          }),
          category: 'series',
        })),
      }),
    });
    const harness = createHarness({
      providers: [series('neither', []), series('season', ['season'])],
    });
    const response = await settle(
      harness.search({ query: { category: 'series', title: 'paper', season: 1, episode: 3 } }),
    );
    expect(harness.executor.calls.map(({ request }) => queryOf(request))).toMatchObject([
      { season: null, episode: null },
      { season: 1, episode: null },
    ]);
    expect(names(response)).toEqual(['neither:1', 'season:1', 'season:2']);
  });
});

describe('selecting providers', () => {
  const providers = [
    provider('movies', ['m']),
    provider('games', ['g'], { manifest: { id: 'games', categories: ['game'] } }),
    provider('off', ['o'], { enabled: false }),
    provider('by-year', ['y'], {
      manifest: {
        id: 'by-year',
        capabilities: {
          transports: ['http'],
          pagination: { mode: 'none' },
          searchFields: ['year', 'aliases'],
        },
      },
    }),
  ];
  const asked = async (request: Partial<SearchRequest>) => {
    const harness = createHarness({ providers });
    const response = await harness.search(request);
    return { response, calls: harness.executor.calls };
  };

  it('asks every enabled provider of the category', async () => {
    const { response, calls } = await asked({});
    expect(calls.map(({ id }) => id).sort()).toEqual(['by-year', 'movies']);
    expect(response).toMatchObject({ partial: false, stale: false });
    expect(response.nextCursor).toBeUndefined();
  });

  it('honors the filter and explains why a named provider cannot answer', async () => {
    const { response, calls } = await asked({ providers: ['movies', 'games', 'off', 'movies'] });
    expect(calls.map(({ id }) => id)).toEqual(['movies']);
    expect(response.partial).toBe(true);
    expect(response.providers).toMatchObject([
      { provider: { id: 'games' }, status: 'failed', error: { code: 'UNSUPPORTED_CAPABILITY' } },
      { provider: { id: 'movies', version: '1.0.0' }, status: 'ok', releases: 1, hasMore: false },
      { provider: { id: 'off' }, status: 'failed', error: { code: 'PROVIDER_DISABLED' } },
    ]);
  });

  it('can require search fields', async () => {
    const { calls } = await asked({ requires: ['year'] });
    expect(calls.map(({ id }) => id)).toEqual(['by-year']);
  });

  it('gives a provider only what it declares', async () => {
    const query = {
      ...MOVIE,
      title: ' paper   boat ',
      aliases: ['paper boat', 'boat', 'boat'],
      year: 2021,
      language: 'pt-BR',
    };
    const { calls } = await asked({ query });
    const seen = Object.fromEntries(calls.map(({ id, request }) => [id, queryOf(request)]));
    expect(seen['movies']).toMatchObject({ title: 'paper boat', aliases: [], year: null });
    expect(seen['by-year']).toMatchObject({ aliases: ['boat'], year: 2021, language: null });
    // It has one page only, so it is asked for all it can give.
    expect(seen['movies']?.pageSize).toBe(100);
  });

  it('returns nothing when no provider fits', async () => {
    const harness = createHarness({ providers: [] });
    await expect(harness.search()).resolves.toEqual({
      items: [],
      providers: [],
      partial: false,
      stale: false,
    });
  });

  it.each<[string, Partial<SearchRequest>, string]>([
    ['an unknown provider', { providers: ['nobody'] }, 'UNKNOWN_PROVIDER'],
    ['an empty filter', { providers: [] }, 'INVALID_QUERY'],
    ['a filter that is too long', { providers: refs('p', 101) }, 'INVALID_QUERY'],
    ['an unknown field', { requires: ['colour' as never] }, 'INVALID_QUERY'],
    ['an invalid query', { query: { ...MOVIE, pageSize: 101 } }, 'INVALID_QUERY'],
    ['a provider cursor', { query: { ...MOVIE, cursor: 'x' } }, 'INVALID_QUERY'],
    ['a foreign cursor', { cursor: 'x' }, 'INVALID_CURSOR'],
  ])('rejects %s', async (_name, request, code) => {
    const { search, executor, counts } = createHarness({ providers });
    await expect(search(request)).rejects.toMatchObject({ code });
    expect(executor.calls).toEqual([]);
    const reason = code === 'INVALID_CURSOR' ? 'invalid-cursor' : 'invalid-request';
    expect(counts()).toEqual({ [`refused-search/${reason}`]: 1 });
  });

  it('does not repeat the query in an error', async () => {
    const { search } = createHarness({ providers });
    const query = { ...MOVIE, title: '<b>private words</b>' };
    await expect(search({ query })).rejects.not.toThrow('private words');
  });
});

describe('merging', () => {
  it('takes turns, by priority and then by ID, whoever answers first', async () => {
    const providers = [
      provider('a', [], { search: () => after(300, () => page(['a0', 'a1', 'a2'])) }),
      provider('b', ['b0']),
      provider('c', [], { search: () => after(100, () => page(['c0', 'c1'])) }),
    ];
    // Without a weight, the priority affects the merge only.
    const { search } = createHarness({
      providers,
      priorities: { c: 5, a: -1 },
      weights: { priority: 0 },
    });
    const response = await settle(search());
    expect(names(response)).toEqual(['c0', 'b0', 'a0', 'c1', 'a1', 'a2']);
    expect(response.providers.map(({ provider: { id } }) => id)).toEqual(['c', 'b', 'a']);
  });

  it('publishes canonical releases bound to their provider', async () => {
    const release = fakeRelease('ref:1', {
      infoHash: HASH.toUpperCase(),
      seeders: 0,
      attributes: { quality: '720P', 'a.custom': [1] },
      provenance: { infoHash: 'source', seeders: 'source' },
    });
    const { search } = createHarness({
      providers: [
        { manifest: { id: 'a', version: '2.1.0' }, search: () => ({ items: [release] }) },
      ],
    });
    const { items } = await search();
    expect(items).toEqual([
      {
        release: {
          id: 'a@2.1.0/ref:1',
          providerId: 'a',
          category: 'movie',
          metadata: {
            name: 'ref:1',
            description: null,
            bio: null,
            releaseDate: null,
            attributes: { quality: '720p', 'a.custom': [1] },
          },
          infoHash: HASH,
          sizeBytes: null,
          seeders: 0,
          provenance: { infoHash: 'source', seeders: 'source' },
        },
        provider: { id: 'a', version: '2.1.0' },
        ref: 'ref:1',
        stale: false,
        alternatives: [],
        relevance: {
          score: 16,
          signals: { title: 0, availability: 0, priority: 0.5, completeness: 0.125 },
        },
      },
    ]);
    expect(Object.isFrozen(items[0]?.release)).toBe(true);
  });

  const hashed = (ref: string, origin?: 'source' | 'inferred', infoHash = HASH) => ({
    items: [fakeRelease(ref, { infoHash, ...(origin && { provenance: { infoHash: origin } }) })],
  });

  it('combines releases with the same stated info hash and keeps both descriptions', async () => {
    const { search, counts } = createHarness({
      providers: [
        provider('a', [], { search: () => hashed('a1', 'source') }),
        provider('b', [], { search: () => hashed('b1', 'source', HASH.toUpperCase()) }),
      ],
    });
    const { items, providers } = await search();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      provider: { id: 'a' },
      release: { metadata: { name: 'a1' } },
      alternatives: [{ provider: { id: 'b' }, ref: 'b1', release: { metadata: { name: 'b1' } } }],
    });
    expect(providers.map(({ releases }) => releases)).toEqual([1, 1]);
    expect(counts()['search-duplicates']).toBe(0);
  });

  it.each([
    ['a guessed hash', 'inferred', HASH],
    ['a hash of unknown origin', undefined, HASH],
    ['another hash', 'source', 'b'.repeat(40)],
  ] as const)('keeps releases with %s apart', async (_name, origin, infoHash) => {
    const { search } = createHarness({
      providers: [
        provider('a', [], { search: () => hashed('same', 'source') }),
        provider('b', [], { search: () => hashed('same', origin, infoHash) }),
      ],
    });
    expect((await search()).items).toHaveLength(2);
  });

  it('drops a reference that a provider repeats', async () => {
    const { search, counts } = createHarness({ providers: [provider('a', ['x', 'y', 'x'])] });
    const response = await search();
    expect(names(response)).toEqual(['x', 'y']);
    expect(counts()['search-duplicates']).toBe(1);
  });

  it('filters by fields the provider does not support', async () => {
    const items = [2020, 2021].map((year) => fakeRelease(String(year), { attributes: { year } }));
    const { search } = createHarness({
      providers: [provider('a', [], { search: () => ({ items }) })],
    });
    expect(names(await search({ query: { ...MOVIE, year: 2021 } }))).toEqual(['2021']);
  });
});

describe('failures', () => {
  it('returns what the others found', async () => {
    const { search, counts, logger } = createHarness({
      providers: [
        provider('good', ['g']),
        failing('limited', 'RATE_LIMITED'),
        failing('refused', 'ACCESS_DENIED'),
        { manifest: { id: 'broken' }, search: () => ({ items: 'nonsense' }) },
        {
          manifest: { id: 'crash' },
          search: () => {
            throw new TypeError('secret detail');
          },
        },
        { manifest: { id: 'stuck' }, search: hang },
      ],
    });
    const response = await settle(search());
    expect(names(response)).toEqual(['g']);
    expect(response.partial).toBe(true);
    const codes = response.providers.map(({ provider: { id }, error, hasMore }) => [
      ...[id, error?.code, hasMore],
    ]);
    expect(codes).toEqual([
      ['broken', 'INVALID_OUTPUT', false],
      ['crash', 'INTERNAL', false],
      ['good', undefined, false],
      ['limited', 'RATE_LIMITED', true],
      ['refused', 'ACCESS_DENIED', false],
      ['stuck', 'TIMEOUT', true],
    ]);
    expect(JSON.stringify([response, logger.entries])).not.toContain('secret detail');
    expect(counts()).toMatchObject({
      'search/first/partial': 1,
      'provider-call/search/stuck/TIMEOUT': 1,
      'provider-call/search/good/ok': 1,
    });
  });

  it('says so when every provider failed', async () => {
    const { search, counts } = createHarness({ providers: [failing('a', 'UNAVAILABLE')] });
    await expect(search()).resolves.toMatchObject({ items: [], partial: true });
    expect(counts()['search/first/failed']).toBe(1);
  });

  it('ends at its deadline with what has arrived', async () => {
    const { search } = createHarness({
      providers: [
        provider('fast', ['f']),
        provider('slow', [], { search: () => after(9000, () => page(['s'])) }),
      ],
      search: { deadlineMs: 5000 },
    });
    const startedAt = Date.now();
    const response = await settle(search());
    expect(Date.now() - startedAt).toBeLessThanOrEqual(5000);
    expect(names(response)).toEqual(['f']);
    expect(response.providers[1]).toMatchObject({ error: { code: 'TIMEOUT' }, hasMore: true });
  });

  it('offers a failed provider once more on the next page, then gives it up', async () => {
    const { all } = createHarness({
      providers: [failing('a', 'UNAVAILABLE'), provider('b', ['b'])],
    });
    const pages = await all();
    expect(pages.map(({ items }) => items.length)).toEqual([1, 0]);
    expect(pages[1]?.providers).toMatchObject([{ provider: { id: 'a' }, hasMore: false }]);
  });

  it('lets a provider that has recovered catch up', async () => {
    let calls = 0;
    const { all } = createHarness({
      providers: [
        provider('b', ['b0']),
        provider('a', [], {
          search: () => {
            calls += 1;
            if (calls === 1) throw new ProviderError('UNAVAILABLE', 'x');
            return page(['a0']);
          },
        }),
      ],
    });
    expect((await all()).map(names)).toEqual([['b0'], ['a0']]);
  });

  it('refuses a page that is too large', async () => {
    const attributes = { text: Array.from({ length: 8 }, () => 'x'.repeat(1900)) };
    const metadata = {
      name: 'n',
      description: '€'.repeat(4900),
      bio: '€'.repeat(4900),
      releaseDate: null,
      attributes,
    };
    const items = refs('r', 60).map((ref) => fakeRelease(ref, { metadata }));
    const { search } = createHarness({
      providers: [provider('a', [], { search: () => ({ items }) })],
    });
    await expect(search()).resolves.toMatchObject({
      items: [],
      providers: [{ error: { code: 'INVALID_OUTPUT' } }],
    });
  });

  it('gives no more work to a provider that never returns', async () => {
    const { search, executor } = createHarness({
      providers: [{ manifest: { id: 'stuck' }, search: hang }],
      search: { providerTimeoutMs: 1000 },
    });
    for (let index = 0; index < 6; index += 1) {
      await settle(search({ query: { ...MOVIE, title: `t${String(index)}` } }));
    }
    expect(executor.calls).toHaveLength(4);
    expect(executor.providers()[0]?.abandoned).toBe(4);
  });
});

describe('cancellation and admission', () => {
  it('stops the providers when the caller leaves', async () => {
    const ended = vi.fn(untilEnded);
    const { search, counts, executor } = createHarness({
      providers: [{ manifest: { id: 'a' }, search: (_query, call) => ended(call) }],
    });
    const caller = new AbortController();
    const running = search({}, caller.signal);
    running.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.advanceTimersByTimeAsync(10);
    expect(ended.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(executor.providers()[0]).toMatchObject({ active: 0, abandoned: 0 });
    expect(counts()).toMatchObject({ 'search/first/cancelled': 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares one request between identical searches, and one may leave', async () => {
    const { search, executor, counts } = createHarness({
      providers: [provider('a', [], { search: () => after(500, () => page(['x'])) })],
    });
    const leaving = new AbortController();
    const first = search({}, leaving.signal);
    first.catch(() => undefined);
    const second = search({ query: { ...MOVIE, title: ' paper ' } });
    await vi.advanceTimersByTimeAsync(100);
    leaving.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(names(await settle(second))).toEqual(['x']);
    expect(executor.calls).toHaveLength(1);
    expect(counts()['cache/search/a/coalesced']).toBe(1);
  });

  it('bounds the calls that run at once and lets every provider have its turn', async () => {
    let [running, most] = [0, 0];
    const ids = refs('p', 12);
    const { search, executor } = createHarness({
      providers: ids.map((id) =>
        provider(id, [], {
          search: () => {
            running += 1;
            most = Math.max(most, running);
            return after(100, () => {
              running -= 1;
              return page([id]);
            });
          },
        }),
      ),
      search: { concurrency: 3 },
    });
    const response = await settle(search());
    expect(most).toBe(3);
    expect(response.items).toHaveLength(12);
    expect(new Set(executor.calls.map(({ id }) => id)).size).toBe(12);
  });

  it('limits the calls to one provider over all searches', async () => {
    let [running, most] = [0, 0];
    const { search } = createHarness({
      providers: [
        provider('a', [], {
          search: () => {
            running += 1;
            most = Math.max(most, running);
            return after(100, () => {
              running -= 1;
              return page([]);
            });
          },
        }),
      ],
    });
    const titles = refs('t', 6);
    await settle(Promise.all(titles.map((title) => search({ query: { ...MOVIE, title } }))));
    expect(most).toBe(2);
  });

  it('reports a full queue as a failure of the provider', async () => {
    const { search } = createHarness({
      providers: [provider('a', [], { search: () => after(100, () => page(['x'])) })],
      search: { queueSize: 0, providerConcurrency: 1 },
    });
    const titles = ['one', 'two'];
    const [first, second] = await settle(
      Promise.all(titles.map((title) => search({ query: { ...MOVIE, title } }))),
    );
    expect(first?.items).toHaveLength(1);
    expect(second?.providers).toMatchObject([{ error: { code: 'UNAVAILABLE' } }]);
  });

  it('refuses a search too many, and accepts again afterwards', async () => {
    const { search, counts } = createHarness({
      providers: [provider('a', [], { search: () => after(100, () => page(['x'])) })],
      search: { maxSearches: 1 },
    });
    const first = search();
    await expect(search()).rejects.toMatchObject({ code: 'OVERLOADED' });
    await settle(first);
    await expect(search()).resolves.toMatchObject({ partial: false });
    expect(counts()['refused-search/overloaded']).toBe(1);
  });

  it('lets running searches finish on shutdown, and accepts no more', async () => {
    const { search, service, calls } = createHarness({
      providers: [
        provider('a', [], { search: () => after(100, () => page(['x'])) }),
        provider('b', ['y']),
      ],
      search: { concurrency: 1 },
    });
    const running = search();
    await vi.advanceTimersByTimeAsync(10);
    service.close();
    calls.close();
    await expect(search()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const response = await settle(running);
    expect(names(response)).toEqual(['x']);
    expect(response.providers[1]).toMatchObject({ error: { code: 'UNAVAILABLE' } });
  });
});

describe('observability', () => {
  it('neither logs nor counts anything that could identify a query', async () => {
    const harness = createHarness({
      providers: [
        provider('a', ['private-ref'], {
          manifest: {
            capabilities: {
              transports: ['http'],
              pagination: { mode: 'cursor', maxPageSize: 10 },
              searchFields: [],
            },
          },
          search: () => page(['private-ref'], 'private-cursor'),
        }),
      ],
    });
    await harness.all({ query: { ...MOVIE, title: 'private title' } });
    const { logger, executor, counts } = harness;
    expect(logger.entries.length).toBeGreaterThan(0);
    expect(JSON.stringify([logger.entries, executor.logger.entries, counts()])).not.toContain(
      'private',
    );
  });
});
