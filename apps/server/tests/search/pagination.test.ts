import { ProviderError, releaseRef } from '@trickster/sdk';
import { MAX_RELEVANCE_BYTES, type IdentityLedger } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeRelease, type FakeProvider } from '../../../../tests/support/fake-executor.js';
import { createHarness, MOVIE, names, page, paged, refs } from '../support/search.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const sized = (pageSize: number) => ({ query: { ...MOVIE, pageSize } });
const HASH = 'c'.repeat(40);
/** What resolution does once it has examined an artifact. */
const verify = (identities: IdentityLedger, id: string, ref: string, infoHash: string) => {
  identities.record({ id, version: '1.0.0' }, releaseRef(ref), { infoHash, basis: 'torrent' });
};

describe('following a cursor', () => {
  it('returns every release once, in the order of one large page', async () => {
    const providers = [paged('a', 23, 5), paged('b', 4, 10), paged('c', 12, 3)];
    const [expected] = await createHarness({
      providers: [paged('a', 23, 100), paged('b', 4, 100), paged('c', 12, 100)],
    }).all(sized(100));
    const pages = await createHarness({ providers }).all(sized(7));
    expect(pages.flatMap(names)).toEqual(expected === undefined ? [] : names(expected));
    expect(pages.map(({ items }) => items.length)).toEqual([7, 7, 7, 7, 7, 4]);
    expect(pages.every(({ partial }) => !partial)).toBe(true);
  });

  it('gives the same result every time', async () => {
    const run = async () => {
      const providers = [paged('a', 9, 4), paged('b', 9, 2)];
      return (await createHarness({ providers }).all(sized(5))).map(names);
    };
    await expect(run()).resolves.toEqual(await run());
  });

  it('asks a provider without pagination once and serves the rest from that page', async () => {
    const { all, executor } = createHarness({
      providers: [{ manifest: { id: 'a' }, search: () => page(refs('a', 12)) }],
    });
    const pages = await all(sized(5));
    expect(pages.map(({ items }) => items.length)).toEqual([5, 5, 2]);
    expect(executor.calls).toHaveLength(1);
  });

  it('asks again if the page is no longer cached', async () => {
    const { all, executor } = createHarness({
      providers: [{ manifest: { id: 'a' }, search: () => page(refs('a', 12)) }],
      cache: { searchTtlSeconds: 0 },
    });
    expect((await all(sized(5))).flatMap(names)).toEqual(refs('a', 12));
    expect(executor.calls).toHaveLength(3);
  });

  it('copes with a page that has become shorter', async () => {
    let calls = 0;
    const { all } = createHarness({
      providers: [
        {
          manifest: { id: 'a' },
          search: () => {
            calls += 1;
            return page(refs('a', calls === 1 ? 12 : 2));
          },
        },
      ],
      cache: { searchTtlSeconds: 0 },
    });
    expect((await all(sized(5))).map(({ items }) => items.length)).toEqual([5, 0]);
  });

  it('does not return a release again that was on an earlier page', async () => {
    const late = [...refs('b', 3), 'b-same'];
    const { all, counts, identities } = createHarness({
      providers: [
        { manifest: { id: 'a' }, search: () => page(['a-same']) },
        { manifest: { id: 'b' }, search: () => page(late) },
      ],
    });
    for (const id of ['a', 'b']) verify(identities, id, `${id}-same`, HASH);
    // The second page is full before the repeated release is reached.
    expect((await all(sized(2))).map(names)).toEqual([['a-same', 'b0'], ['b1', 'b2'], []]);
    expect(counts()['search-duplicates']).toBe(1);
  });
});

describe('releases that change between pages', () => {
  /** Serves `first` to the first request and `then` to the others. */
  const changing = (id: string, first: ReturnType<typeof page>, then: ReturnType<typeof page>) => {
    let calls = 0;
    return {
      manifest: {
        id,
        capabilities: {
          transports: ['http' as const],
          pagination: { mode: 'cursor' as const, maxPageSize: 25 },
          searchFields: [],
        },
      },
      search: () => {
        calls += 1;
        return calls === 1 ? first : then;
      },
    };
  };

  it('returns a release once, even if it is verified after it has been returned', async () => {
    const { search, identities } = createHarness({
      providers: [changing('a', page(['x', 'y'], 'next'), page(['x', 'z']))],
    });
    const first = await search(sized(2));
    verify(identities, 'a', 'x', HASH);
    const second = await search({ ...sized(2), cursor: first.nextCursor ?? '' });
    expect([first, second].map(names)).toEqual([['x', 'y'], ['z']]);
  });

  it('does not return an alternative again as an item of its own', async () => {
    const { search, identities } = createHarness({
      providers: [
        { manifest: { id: 'a' }, search: () => page(['a0']) },
        changing('b', page(['b0', 'b1'], 'next'), page(['b0', 'b2'])),
      ],
    });
    verify(identities, 'a', 'a0', HASH);
    verify(identities, 'b', 'b0', HASH);
    const first = await search(sized(2));
    expect(first.items[0]?.alternatives.map(({ ref }) => ref)).toEqual(['b0']);
    // Nobody knows any more that it is the same as `a0`.
    identities.forget({ id: 'b', version: '1.0.0' }, releaseRef('b0'));
    const second = await search({ ...sized(2), cursor: first.nextCursor ?? '' });
    expect([first, second].map(names)).toEqual([['a0', 'b1'], ['b2']]);
  });

  it('counts items, not alternatives, against the limit of results', async () => {
    const { all, identities } = createHarness({
      providers: [paged('a', 6, 6), paged('b', 6, 6)],
      search: { maxResults: 4 },
    });
    for (const id of ['a', 'b']) {
      refs(id, 6).forEach((ref, index) => {
        verify(identities, id, ref, String(index).repeat(40));
      });
    }
    const pages = await all(sized(2));
    expect(pages.map(names)).toEqual([
      ['a0', 'a1'],
      ['a2', 'a3'],
    ]);
  });
});

describe('refusing a cursor', () => {
  const providers = [paged('a', 30, 10), paged('b', 30, 10)];
  const cursorOf = async (options: Partial<Parameters<typeof createHarness>[0]> = {}) => {
    const { nextCursor } = await createHarness({ providers, ...options }).search();
    if (nextCursor === undefined) throw new Error('expected a cursor');
    return nextCursor;
  };

  it('continues after a restart', async () => {
    const cursor = await cursorOf();
    await expect(createHarness({ providers }).search({ cursor })).resolves.toMatchObject({
      partial: false,
    });
  });

  it.each<[string, object, object]>([
    ['another title', {}, { query: { ...MOVIE, title: 'other' } }],
    ['another page size', {}, sized(10)],
    ['another language', {}, { query: { ...MOVIE, language: 'pt-BR' } }],
    ['another filter', {}, { providers: ['a'] }],
    [
      'another version',
      { providers: [paged('a', 30, 10, { version: '1.0.1' }), providers[1]] },
      {},
    ],
    ['a removed provider', { providers: [providers[0]] }, {}],
    ['an additional provider', { providers: [...providers, paged('c', 1, 1)] }, {}],
    ['another configuration', { scopes: { a: 'changed' } }, {}],
    ['another order', { priorities: { b: 1 } }, {}],
  ])('rejects it for %s', async (_name, options, request) => {
    const cursor = await cursorOf();
    const harness = createHarness({ providers, ...options });
    await expect(harness.search({ ...request, cursor })).rejects.toMatchObject({
      code: 'CURSOR_MISMATCH',
    });
    expect(harness.executor.calls).toEqual([]);
  });

  it('rejects it once it has expired, or when the key has been rotated', async () => {
    const cursor = await cursorOf();
    await expect(createHarness({ providers, key: 9 }).search({ cursor })).rejects.toMatchObject({
      code: 'INVALID_CURSOR',
    });
    vi.advanceTimersByTime(900_000);
    const { search, counts } = createHarness({ providers });
    await expect(search({ cursor })).rejects.toMatchObject({ code: 'EXPIRED_CURSOR' });
    expect(counts()).toEqual({ 'refused-search/invalid-cursor': 1 });
  });
});

describe('bounds', () => {
  const cursors = (
    id: string,
    next: (cursor: string | null) => string,
    items = 1,
  ): FakeProvider => ({
    manifest: {
      id,
      capabilities: {
        transports: ['http'],
        pagination: { mode: 'cursor', maxPageSize: 10 },
        searchFields: [],
      },
    },
    search: ({ cursor }) => page(refs(`${cursor ?? 'start'}-`, items), next(cursor)),
  });

  it.each<[string, (cursor: string | null) => string, number]>([
    ['itself', () => 'same', 2],
    ['an earlier page', (cursor) => (cursor === 'x' ? 'y' : 'x'), 3],
  ])('stops at a cursor that leads back to %s', async (_name, next, calls) => {
    const { all, executor, counts } = createHarness({ providers: [cursors('a', next)] });
    const pages = await all(sized(1));
    expect(executor.calls).toHaveLength(calls);
    expect(pages.at(-1)).toMatchObject({
      partial: true,
      providers: [{ status: 'ok', hasMore: false, truncated: 'repeated-cursor' }],
    });
    expect(counts()['truncated/a/repeated-cursor']).toBe(1);
  });

  const endless = (items: number) =>
    cursors('a', (cursor) => String(Number(cursor ?? 0) + 1), items);

  it('asks for a limited number of pages per search, then for no more than the depth allows', async () => {
    const { all, executor } = createHarness({
      providers: [endless(0)],
      search: { maxPagesPerSearch: 2, maxDepth: 5 },
    });
    const first = await all({}, 1);
    expect(executor.calls).toHaveLength(2);
    expect(first[0]).toMatchObject({ items: [], partial: false, providers: [{ hasMore: true }] });
    const pages = await all();
    expect(pages.at(-1)?.providers).toMatchObject([{ truncated: 'depth-limit' }]);
    // Empty pages are cached too.
    expect(executor.calls).toHaveLength(5);
  });

  it('returns a limited number of releases over all pages', async () => {
    const { all } = createHarness({
      providers: [endless(10), paged('b', 5, 10)],
      search: { maxResults: 23, maxDepth: 100 },
    });
    const pages = await all(sized(10));
    expect(pages.map(({ items }) => items.length)).toEqual([10, 10, 3]);
    expect(pages.at(-1)?.providers[0]).toMatchObject({ truncated: 'result-limit' });
  });

  // 40 releases of about 45 KB: just below the limit of a page.
  const large = (id: string): FakeProvider => ({
    manifest: { id },
    search: () => ({
      items: refs(`${id}-`, 40).map((ref) =>
        fakeRelease(ref, {
          metadata: {
            name: ref,
            description: '€'.repeat(5000),
            bio: '€'.repeat(5000),
            releaseDate: null,
            attributes: { text: Array.from({ length: 8 }, () => 'x'.repeat(1900)) },
          },
        }),
      ),
    }),
  });

  it('ends a response early when it gets too large, and loses nothing', async () => {
    const { all } = createHarness({ providers: refs('p', 3).map(large) });
    const pages = await all(sized(100));
    expect(pages[0]?.items.length).toBeGreaterThan(80);
    expect(pages[0]?.items.length).toBeLessThan(100);
    expect(pages[0]).toMatchObject({ partial: false });
    expect(new Set(pages.flatMap(names)).size).toBe(120);
    expect(pages.flatMap(names)).toHaveLength(120);
  });

  it('counts what it returns, not the average of a page', async () => {
    const hashOf = (index: number) => index.toString(16).padStart(40, '0');
    // Every provider has the same 50 large releases first, then 50 small ones.
    const uneven = (id: string): FakeProvider => ({
      manifest: { id },
      search: () => ({
        items: refs(`${id}-`, 100).map((ref, index) =>
          fakeRelease(ref, {
            infoHash: hashOf(index),
            ...(index < 50 && {
              metadata: {
                name: ref,
                description: '€'.repeat(5000),
                bio: '€'.repeat(5000),
                releaseDate: null,
                attributes: {},
              },
            }),
          }),
        ),
      }),
    });
    const { all, identities } = createHarness({ providers: refs('p', 8).map(uneven) });
    for (const id of refs('p', 8)) {
      refs(`${id}-`, 100).forEach((ref, index) => {
        verify(identities, id, ref, hashOf(index));
      });
    }
    const pages = await all(sized(50));
    const sizes = pages.map(({ items }) => Buffer.byteLength(JSON.stringify(items)));
    const limit = 4 * 1024 * 1024;
    expect(Math.max(...sizes)).toBeLessThanOrEqual(limit);
    // It ends early only because the next release, of about 31 KB, does not fit next to the room
    // reserved for the relevance of each.
    expect(pages[0]?.items.length).toBeLessThan(50);
    expect(sizes[0]).toBeGreaterThan(limit - 32 * 1024 - 50 * MAX_RELEVANCE_BYTES);
    // Each of the 100 releases once, although their alternatives are spread over two pages.
    const hashes = pages.flatMap(({ items }) => items.map(({ release }) => release.infoHash));
    expect(hashes).toHaveLength(100);
    expect(new Set(hashes).size).toBe(100);
  });

  it('holds a limited amount of data, and leaves the other providers to the next page', async () => {
    const { search, executor } = createHarness({ providers: refs('p', 30).map(large) });
    const first = await search(sized(25));
    // About 18 pages fill the budget, and up to 7 more may be on their way by then.
    expect(executor.calls.length).toBeGreaterThanOrEqual(18);
    expect(executor.calls.length).toBeLessThanOrEqual(26);
    const waiting = first.providers.filter(({ status, releases }) => status === 'ok' && !releases);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every(({ hasMore }) => hasMore)).toBe(true);
    const second = await search({ ...sized(25), cursor: first.nextCursor ?? '' });
    const served = new Set(second.items.map(({ provider }) => provider.id));
    expect(waiting.every(({ provider }) => served.has(provider.id))).toBe(true);
  });

  it('keeps the position of a provider that fails on a later page', async () => {
    let failures = 1;
    const provider = paged('a', 6, 2);
    const { all } = createHarness({
      providers: [
        {
          ...provider,
          search: (query, call) => {
            if (query.cursor === '2' && failures > 0) {
              failures -= 1;
              throw new ProviderError('TIMEOUT', 'x');
            }
            return provider.search?.(query, call);
          },
        },
      ],
    });
    const pages = await all(sized(4));
    expect(pages.map(names)).toEqual([refs('a', 2), refs('a', 4, 2)]);
    expect(pages[0]).toMatchObject({
      partial: true,
      providers: [{ status: 'failed', releases: 2 }],
    });
  });

  it('gives up a provider that rejects its own cursor', async () => {
    const provider = paged('a', 6, 2);
    const { all } = createHarness({
      providers: [
        {
          ...provider,
          search: (query, call) => {
            if (query.cursor !== null) throw new ProviderError('INVALID_CURSOR', 'x');
            return provider.search?.(query, call);
          },
        },
      ],
    });
    const pages = await all(sized(2));
    expect(pages).toHaveLength(2);
    expect(pages[1]).toMatchObject({ providers: [{ error: { code: 'INVALID_CURSOR' } }] });
  });
});
