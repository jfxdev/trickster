import { releaseRef, type JsonObject, type SearchField } from '@trickster/sdk';
import type { SearchRequest, SearchResponse } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { after, fakeRelease, type FakeProvider } from '../../../../tests/support/fake-executor.js';
import { createHarness, MOVIE, names, paged, refs } from '../support/search.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const HASH = 'd'.repeat(40);
const named = (ref: string, name: string, attributes: JsonObject = {}, more: object = {}) => {
  const release = fakeRelease(ref, { attributes, ...more });
  return { ...release, metadata: { ...release.metadata, name } };
};
const provider = (
  id: string,
  items: readonly object[],
  searchFields: SearchField[] = [],
): FakeProvider => ({
  manifest: {
    id,
    capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields },
  },
  search: () => ({ items }),
});
const sized = (pageSize: number, more: object = {}) => ({ query: { ...MOVIE, pageSize, ...more } });
const ids = ({ items }: SearchResponse) => items.map(({ release }) => release.id);

/** Every third release is about paper, and the last ones most of all. */
const mixed = (id: string, count: number) =>
  provider(
    id,
    refs(id, count).map((ref, index) =>
      named(ref, index % 3 === 2 ? `Paper ${'x'.repeat(20 - index)}` : `Clock ${ref}`),
    ),
  );

describe('a ranked page', () => {
  it('has the releases of the fair merge, in order of relevance', async () => {
    const providers = [mixed('a', 12), mixed('b', 12), mixed('c', 4)];
    const { all } = createHarness({ providers, priorities: { a: 100 } });
    const ranked = await all(sized(6));
    expect(ranked.map(({ items }) => items.length)).toEqual([6, 6, 6, 6, 4]);
    // Two of each provider, although `a` has the highest priority there is.
    expect(ranked[0]?.providers.map(({ releases }) => releases)).toEqual([2, 2, 2]);
    expect(ids(ranked[0] as SearchResponse).sort()).toEqual(
      ['a', 'b', 'c'].flatMap((id) => [`${id}@1.0.0/${id}0`, `${id}@1.0.0/${id}1`]),
    );
    for (const { items } of ranked) {
      const scores = items.map(({ relevance }) => relevance.score);
      expect(scores).toEqual(scores.toSorted((one, other) => other - one));
    }
    expect(new Set(ranked.flatMap(ids)).size).toBe(28);
  });

  it('is ranked by itself: a later page may have a better match', async () => {
    const { all } = createHarness({
      providers: [provider('a', [named('1', 'Clock'), named('2', 'Harbor'), named('3', 'Paper')])],
    });
    const pages = await all(sized(2));
    expect(pages.map(names)).toEqual([['Clock', 'Harbor'], ['Paper']]);
    const [whole] = await all(sized(3));
    expect(whole && names(whole)).toEqual(['Paper', 'Clock', 'Harbor']);
  });

  it('costs the sources nothing', async () => {
    const providers = () => [paged('a', 60, 10), paged('b', 60, 10)];
    const harness = createHarness({ providers: providers() });
    await harness.search(sized(20));
    expect(harness.executor.calls).toHaveLength(2);
  });

  it('does not depend on who answers first', async () => {
    const run = async (delays: readonly number[]) => {
      const providers = delays.map((delay, index): FakeProvider => ({
        manifest: { id: `p${String(index)}` },
        search: () =>
          after(delay, () => ({ items: refs('r', 5).map((ref) => named(ref, 'Paper')) })),
      }));
      const work = createHarness({ providers }).search(sized(9));
      await vi.advanceTimersByTimeAsync(1000);
      return ids(await work);
    };
    const first = await run([10, 200, 30]);
    expect(await run([300, 20, 100])).toEqual(first);
    // All are equally relevant, so the turns of the merge remain.
    expect(first.slice(0, 4)).toEqual(['p0@1.0.0/r0', 'p1@1.0.0/r0', 'p2@1.0.0/r0', 'p0@1.0.0/r1']);
  });

  it('gives the same pages when a cursor is used again, or after a restart', async () => {
    const providers = () => [mixed('a', 12), mixed('b', 12)];
    const one = createHarness({ providers: providers() });
    const { nextCursor: cursor = '' } = await one.search(sized(5));
    const expected = await one.search({ ...sized(5), cursor });
    const again = await one.search({ ...sized(5), cursor });
    const restarted = await createHarness({ providers: providers() }).search({
      ...sized(5),
      cursor,
    });
    expect(again.items).toEqual(expected.items);
    expect(restarted.items).toEqual(expected.items);
  });
});

describe('filters', () => {
  const items = [
    named('other', 'Paper', { year: 1999, languages: ['en'] }),
    named('silent', 'Paper boat'),
    named('odd', 'Paper boat', { year: 'soon', languages: 5 }),
    named('match', 'Paper boats', { year: 2021, languages: ['pt-BR'] }),
  ];
  const wanted = sized(10, { year: 2021, language: 'pt-BR' });

  it('leave out what is known not to match, however good its title is', async () => {
    const { search } = createHarness({ providers: [provider('a', items)] });
    const response = await search(wanted);
    // Nothing is lost for not saying.
    expect(ids(response)).toEqual(['a@1.0.0/match', 'a@1.0.0/silent', 'a@1.0.0/odd']);
  });

  it('move down what a provider returns although it claims to filter', async () => {
    const { search } = createHarness({
      providers: [provider('a', items.toReversed(), ['year', 'language'])],
    });
    const response = await search(wanted);
    expect(ids(response)[0]).toBe('a@1.0.0/match');
    expect(response.items).toHaveLength(4);
    const other = response.items.find(({ ref }) => ref === 'other');
    expect(other?.relevance.signals).toMatchObject({ title: 1, year: 0, language: 0 });
  });
});

describe('preferences', () => {
  const items = [
    named('plain', 'Paper'),
    named('cut', 'Paper', { edition: 'Director’s Cut', quality: '720p' }),
    named('uhd', 'Paper', { edition: 'Extended', quality: '4K' }),
  ];
  const { search, executor } = createHarness({ providers: [provider('a', items)] });

  it('move releases up without leaving any out or telling the provider', async () => {
    const quality = await search({ preferences: { quality: '2160p' } });
    expect(ids(quality)).toEqual(['a@1.0.0/uhd', 'a@1.0.0/plain', 'a@1.0.0/cut']);
    const edition = await search({ preferences: { edition: '  directors   cut' } });
    expect(ids(edition)[0]).toBe('a@1.0.0/cut');
    expect(edition.items).toHaveLength(3);
    // The second search was answered from the cache, so the preference was not part of the query.
    expect(executor.calls).toHaveLength(1);
  });

  it.each<[unknown, string]>([
    [{ platform: 'PC' }, 'preferences.platform: does not apply'],
    [{ quality: '' }, 'preferences.quality: is not a valid label'],
    [{ quality: 1080 }, 'preferences.quality: is not a valid label'],
    [{ edition: '<b>private</b>' }, 'preferences.edition: is not a valid label'],
    [{ edition: 'x'.repeat(101) }, 'preferences.edition: is not a valid label'],
    [{ private: 1 }, 'preferences: unknown preference'],
    [null, 'preferences: must be an object'],
    [['quality'], 'preferences: must be an object'],
  ])('refuses %j', async (preferences, issue) => {
    const work = search({ preferences } as Partial<SearchRequest>);
    await expect(work).rejects.toMatchObject({ code: 'INVALID_QUERY' });
    await expect(work).rejects.toThrow(issue);
    await expect(work).rejects.not.toThrow('private');
  });
});

describe('a cursor', () => {
  const providers = [mixed('a', 12), mixed('b', 12)];
  const cursorOf = async (preferences?: SearchRequest['preferences']) => {
    const { nextCursor } = await createHarness({ providers }).search({
      ...sized(5),
      ...(preferences && { preferences }),
    });
    return nextCursor ?? '';
  };

  it.each<[string, Omit<Parameters<typeof createHarness>[0], 'providers'>, object]>([
    ['other weights', { weights: { availability: 0 } }, {}],
    // The providers stay in the same order, but their scores change.
    ['another priority', { priorities: { a: 1 } }, {}],
    ['a preference', {}, { preferences: { quality: '1080p' } }],
  ])('is refused with %s', async (_name, options, request) => {
    const harness = createHarness({ providers, ...options });
    const work = harness.search({ ...sized(5), ...request, cursor: await cursorOf() });
    await expect(work).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    expect(harness.executor.calls).toEqual([]);
  });

  it('goes on with the same preferences, however they are spaced', async () => {
    const cursor = await cursorOf({ edition: 'final cut' });
    const { search } = createHarness({ providers });
    const next = { ...sized(5), cursor, preferences: { edition: ' final  cut ' } };
    await expect(search(next)).resolves.toMatchObject({ partial: false });
    await expect(search({ ...next, preferences: { edition: 'other' } })).rejects.toMatchObject({
      code: 'CURSOR_MISMATCH',
    });
  });
});

describe('identities', () => {
  const stated = (ref: string, name: string, more: object = {}) =>
    named(ref, name, {}, { infoHash: HASH, provenance: { infoHash: 'source' }, ...more });
  const clock = provider('a', [stated('1', 'Clock')]);
  const paper = provider('b', [stated('2', 'Paper', { seeders: 50_000 })]);

  it('that sources only declare are ranked as separate releases', async () => {
    const { items } = await createHarness({ providers: [clock, paper] }).search();
    expect(items.map(({ ref, identity }) => [ref, identity.status])).toEqual([
      ['2', 'declared'],
      ['1', 'declared'],
    ]);
    expect(items.flatMap(({ alternatives }) => alternatives)).toEqual([]);
  });

  it('that are verified and equal make one item, judged by its own description', async () => {
    const [alone] = (await createHarness({ providers: [clock] }).search()).items;
    const { search, identities } = createHarness({ providers: [clock, paper] });
    for (const [id, ref] of [
      ['a', '1'],
      ['b', '2'],
    ] as const) {
      const verified = { infoHash: HASH, basis: 'torrent' } as const;
      identities.record({ id, version: '1.0.0' }, releaseRef(ref), verified);
    }
    const { items } = await search();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ref: '1',
      identity: { status: 'verified' },
      release: { metadata: { name: 'Clock' }, provenance: { infoHash: 'source' } },
      alternatives: [{ ref: '2', release: { metadata: { name: 'Paper' }, seeders: 50_000 } }],
    });
    // Neither the better title nor the seeders of the alternative count.
    expect(items[0]?.relevance).toEqual(alone?.relevance);
  });
});

it('is counted without revealing what was searched for', async () => {
  const { search, counts, logger } = createHarness({ providers: [mixed('a', 12)] });
  await search(sized(5, { title: 'private words' }));
  expect(counts()).toMatchObject({ 'ranking/movie': 1, 'ranked-releases': 5 });
  expect(JSON.stringify([counts(), logger.entries])).not.toMatch(/private|Clock|Paper/);
});
