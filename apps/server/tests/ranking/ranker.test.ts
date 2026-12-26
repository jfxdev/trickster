import { ATTRIBUTE_LIMITS, type JsonObject, type SearchQueryInput } from '@trickstarr/sdk';
import {
  createWeightedRanker,
  DEFAULT_RANKING,
  MAX_RELEVANCE_BYTES,
  SIGNALS,
  WEIGHT_BOUNDS,
  type RankingWeights,
  type Signal,
} from '@trickstarr/server';
import { describe, expect, it } from 'vitest';
import { rank, ranking, relevanceOf, released } from '../support/ranking.js';

const MOVIE = { category: 'movie', title: 'The Paper Lighthouse' } as const;
const SERIES = { category: 'series', title: 'Paper Harbor' } as const;
const GAME = { category: 'game', title: 'Paper Harbor' } as const;

describe('titles', () => {
  it('puts the same title first, then an alias, then similar ones', () => {
    const query = { ...MOVIE, aliases: ['O Farol de Papel'] };
    const names = [
      'Harbor of Clocks',
      'The Paper Lighthouse 2',
      'O FAROL DE PAPEL',
      'Paper Lighthouse, The',
      'The Paper Boat',
    ];
    const expected = [
      'Paper Lighthouse, The',
      'O FAROL DE PAPEL',
      'The Paper Lighthouse 2',
      'The Paper Boat',
      'Harbor of Clocks',
    ];
    const releases = names.map((name) => released(name));
    expect(ranking(query, releases)).toEqual(expected);
    expect(ranking(query, releases.toReversed())).toEqual(expected);
  });

  it('knows a translation only from an alias', () => {
    const translated = released('O Farol de Papel');
    expect(relevanceOf(MOVIE, translated).signals.title).toBeLessThan(0.3);
    const aliases = ['Le Phare', 'O Farol de Papel'];
    expect(relevanceOf({ ...MOVIE, aliases }, translated).signals.title).toBe(0.95);
  });

  it('counts the best match once, however many aliases match', () => {
    const release = released('The Paper Lighthouse');
    const alone = relevanceOf(MOVIE, release);
    const aliases = ['Paper Lighthouse', 'the paper lighthouse!', 'Lighthouse of Paper'];
    expect(relevanceOf({ ...MOVIE, aliases }, release)).toEqual(alone);
    expect(alone.signals.title).toBe(1);
  });
});

/** What a release scores by one signal. */
const measured = (
  signal: Signal,
  query: SearchQueryInput,
  attributes: JsonObject,
  options: Parameters<typeof released>[2] = {},
  more: Parameters<typeof relevanceOf>[2] = {},
) =>
  relevanceOf(query, released('x', attributes, { category: query.category, ...options }), more)
    .signals[signal];

describe('requested fields', () => {
  it.each<[JsonObject, string | undefined, number | null]>([
    [{ year: 2021 }, undefined, 1],
    [{ year: 2020 }, undefined, 0.4],
    [{ year: 2023 }, undefined, 0.2],
    [{ year: 1999 }, undefined, 0],
    [{}, '2021-05-01', 1],
    [{}, undefined, null],
    [{ year: 'soon' }, undefined, null],
  ])('compares the year of %j and %s', (attributes, releaseDate, expected) => {
    const options = releaseDate === undefined ? {} : { releaseDate };
    expect(measured('year', { ...MOVIE, year: 2021 }, attributes, options)).toBe(expected);
  });

  it.each<[JsonObject, number | null]>([
    [{ languages: ['en', 'pt-BR'] }, 1],
    [{ languages: ['pt'] }, 0.8],
    [{ languages: ['pt-PT', 'en'] }, 0],
    [{ languages: ['dual audio'] }, null],
    [{ languages: [] }, null],
    [{ languages: 'pt-BR' }, null],
    [{}, null],
  ])('compares the language of %j', (attributes, expected) => {
    expect(measured('language', { ...MOVIE, language: 'pt-BR' }, attributes)).toBe(expected);
  });

  it.each<[JsonObject, number | null]>([
    [{ season: 2, episode: 5 }, 1],
    [{ season: 2 }, 0.75],
    [{ episode: 5 }, 0.75],
    [{ season: 1, episode: 5 }, 0],
    [{ season: 2, episode: 6 }, 0],
    [{ season: 'two', episode: -1 }, null],
    [{}, null],
  ])('compares season and episode of %j', (attributes, expected) => {
    expect(measured('episode', { ...SERIES, season: 2, episode: 5 }, attributes)).toBe(expected);
  });

  it('compares a season alone', () => {
    expect(measured('episode', { ...SERIES, season: 0 }, { season: 0, episode: 9 })).toBe(1);
  });

  it.each<[Signal, SearchQueryInput, object, JsonObject, number | null]>([
    ['platform', GAME, { platform: 'PC' }, { platform: 'pc' }, 1],
    ['platform', GAME, { platform: 'PC' }, { platform: 'PC (Windows)' }, 0.75],
    ['platform', GAME, { platform: 'PlayStation 5' }, { platform: 'PlayStation 4' }, 0],
    ['platform', GAME, { platform: 'PlayStation 5' }, { platform: ['PlayStation 5'] }, null],
    ['edition', GAME, { edition: 'deluxe' }, { edition: 'Deluxe Edition' }, 0.75],
    ['edition', MOVIE, { edition: 'extended' }, {}, null],
    ['quality', MOVIE, { quality: '4K' }, { quality: 'UHD' }, 1],
    ['quality', SERIES, { quality: '1080p' }, { quality: 720 }, null],
    ['quality', SERIES, { quality: '1080P' }, { quality: '720p' }, 0],
  ])('compares the %s', (signal, query, preferences, attributes, expected) => {
    expect(measured(signal, query, attributes, {}, { preferences })).toBe(expected);
  });

  it('understands a quality that was too large to normalize', () => {
    const filler = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`x${String(index)}`, 'x'.repeat(2000)]),
    );
    const size = JSON.stringify({ quality: '4K', ...filler, tail: '' }).length;
    const tail = 'x'.repeat(ATTRIBUTE_LIMITS.maxBytes - size);
    const release = released('x', { quality: '4K', ...filler, tail });
    expect(release.metadata.attributes['quality']).toBe('4K');
    const { signals } = relevanceOf(MOVIE, release, { preferences: { quality: '4K' } });
    expect(signals.quality).toBe(1);
  });

  it('judges only what was asked for', () => {
    const always = ['title', 'availability', 'priority', 'completeness'];
    const attributes = { year: 1999, languages: ['en'], season: 3, quality: '720p' };
    for (const query of [MOVIE, SERIES, GAME]) {
      const release = released('x', attributes, { category: query.category });
      expect(Object.keys(relevanceOf(query, release).signals)).toEqual(always);
    }
  });
});

describe('unknown and malformed metadata', () => {
  const query = { ...MOVIE, year: 2021, language: 'pt-BR' };

  it('ranks between a match and a mismatch, and loses nothing', () => {
    const release = (id: string, attributes: JsonObject) =>
      released(MOVIE.title, attributes, { providerId: id });
    const order = rank(
      query,
      [
        release('mismatch', { year: 1980, languages: ['en'] }),
        release('unknown', {}),
        release('malformed', { year: { is: 'odd' }, languages: 7, genres: 'Drama' }),
        release('match', { year: 2021, languages: ['pt-BR'] }),
      ],
      { weights: { completeness: 0 } },
    );
    expect(order.map(({ item }) => item.release.providerId)).toEqual([
      'match',
      'unknown',
      'malformed',
      'mismatch',
    ]);
    expect(order[1]?.relevance).toEqual(order[2]?.relevance);
  });

  it('does not let a release gain by an unusual attribute', () => {
    const plain = relevanceOf(query, released('x'));
    const odd = released('x', {
      'a.score': 1000,
      relevance: { score: 1000 },
      priority: 100,
      availability: 1,
      toString: 'x',
    });
    expect(relevanceOf(query, odd)).toEqual(plain);
  });
});

describe('what the source reports', () => {
  it('counts the order of magnitude of seeders; not saying is neither good nor bad', () => {
    const value = (seeders: number | null) =>
      measured('availability', MOVIE, {}, { seeders }) ?? null;
    expect([0, 1, 9, 10, 100, 5000, 50_000, Number.MAX_SAFE_INTEGER].map(value)).toEqual([
      0, 0.6, 0.6, 0.7, 0.8, 0.9, 1, 1,
    ]);
    expect(value(null)).toBeNull();
  });

  it('never looks at the info hash, stated or not', () => {
    const attributes = { year: 2021 };
    const infoHash = 'a'.repeat(40);
    const without = released('x', attributes);
    const stated = { ...without, infoHash, provenance: { infoHash: 'source' as const } };
    const guessed = { ...without, infoHash, provenance: { infoHash: 'inferred' as const } };
    expect(relevanceOf(MOVIE, stated)).toEqual(relevanceOf(MOVIE, without));
    expect(relevanceOf(MOVIE, guessed)).toEqual(relevanceOf(MOVIE, without));
    // Two releases with the same one stay two.
    expect(rank(MOVIE, [stated, stated])).toHaveLength(2);
    expect(SIGNALS).not.toContain('infoHash');
  });

  it('counts each fact once: completeness leaves out what another signal judges', () => {
    const attributes = { year: 2021, languages: ['en'], quality: '720p', edition: 'first' };
    const all = { ...MOVIE, year: 2021, language: 'en' };
    const preferences = { quality: '720p', edition: 'first' };
    // Genres, description, bio and size remain, and none of them is known.
    expect(measured('completeness', all, attributes, {}, { preferences })).toBe(0);
    expect(measured('completeness', MOVIE, attributes)).toBe(0.5);
    const full = released(
      'x',
      { ...attributes, genres: ['a'] },
      { sizeBytes: 1, description: 'd' },
    );
    expect(relevanceOf(MOVIE, full).signals.completeness).toBe(0.875);
    expect(measured('completeness', GAME, { platform: 'PC' })).toBe(0.111);
    expect(measured('completeness', SERIES, { season: 1 })).toBe(0.111);
  });
});

describe('weights', () => {
  const popular = { seeders: 90_000, sizeBytes: 1, description: 'd', providerId: 'top' };
  const complete = { year: 2021, languages: ['en'], quality: '1080p', edition: 'x', genres: [] };

  it('let priority and availability decide among equal titles only', () => {
    const priorities = { top: 100, low: -100 };
    const query = { ...MOVIE, aliases: ['O Farol de Papel'] };
    for (const good of ['The Paper Lighthouse', 'O Farol de Papel']) {
      for (const worse of ['The Paper Lighthouse 2', 'Paper Lighthouse', 'Lighthouse Paper']) {
        const releases = [
          released(worse, complete, popular),
          released(good, {}, { providerId: 'low', seeders: 0 }),
        ];
        expect(ranking(query, releases, { priorities })[0]).toBe(good);
      }
    }
    const equal = [released('X', {}, { providerId: 'low' }), released('X', {}, popular)];
    const [first] = rank({ ...MOVIE, title: 'X' }, equal, { priorities });
    expect(first?.item.release.providerId).toBe('top');
  });

  it('keep an exact title above an unrelated one even at the limits of the configuration', () => {
    const weights = Object.fromEntries(
      SIGNALS.map((signal) => [
        signal,
        signal === 'title' ? WEIGHT_BOUNDS.title.min : WEIGHT_BOUNDS[signal].max,
      ]),
    );
    const releases = [
      released('Harbor of Clocks', complete, popular),
      released(MOVIE.title, {}, { providerId: 'low', seeders: 0 }),
    ];
    const options = { weights, priorities: { top: 100, low: -100 } };
    expect(ranking(MOVIE, releases, options)[0]).toBe(MOVIE.title);
  });

  it('change the order, and 0 turns a signal off', () => {
    const query = { ...MOVIE, year: 2021 };
    const similar = released('The Paper Lighthouse 2', { year: 2021 });
    const off = released('The Paper Lighthouse', { year: 1980 });
    expect(ranking(query, [off, similar])).toEqual([
      'The Paper Lighthouse 2',
      'The Paper Lighthouse',
    ]);
    expect(ranking(query, [similar, off], { weights: { year: 5 } })[0]).toBe(MOVIE.title);
    const without = relevanceOf(query, off, { weights: { year: 0 } });
    expect(without.signals).not.toHaveProperty('year');
  });

  it('are part of the fingerprint, all of them', () => {
    const { weights } = DEFAULT_RANKING;
    const changed = SIGNALS.map((signal): RankingWeights => ({
      ...weights,
      [signal]: weights[signal] - 1,
    }));
    const prints = [weights, { ...weights }, ...changed].map(
      (each) => createWeightedRanker(each).fingerprint,
    );
    expect(prints[0]).toBe(prints[1]);
    expect(new Set(prints).size).toBe(SIGNALS.length + 1);
  });
});

describe('the result', () => {
  it('explains the score, within bounds', () => {
    const query = { ...SERIES, year: 2021, language: 'pt-BR', season: 1, episode: 2 };
    const attributes = { year: 2020, languages: ['pt'], season: 1, quality: 'WEB 1080p' };
    const release = released('Paper Harbour', attributes, { category: 'series', seeders: 12 });
    const { score, signals } = relevanceOf(query, release, { preferences: { quality: '1080p' } });
    const { weights } = DEFAULT_RANKING;
    const used = Object.entries(signals) as [Signal, number | null][];
    const total = used.reduce((sum, [signal]) => sum + weights[signal], 0);
    const sum = used.reduce((all, [signal, value]) => all + weights[signal] * (value ?? 0.5), 0);
    expect(score).toBe(Math.round((1000 * sum) / total));
    expect(signals).toMatchObject({ year: 0.4, language: 0.8, episode: 0.75, quality: 0.75 });
    // The largest explanation there can be.
    const longest = Object.fromEntries(SIGNALS.map((signal) => [signal, 0.125]));
    const json = JSON.stringify({ relevance: { score: 1000, signals: longest } });
    expect(json.length).toBeLessThanOrEqual(MAX_RELEVANCE_BYTES);
  });

  it('reaches both ends of the scale', () => {
    const attributes = { year: 2021, quality: 'x', edition: 'x', languages: ['en'], genres: ['a'] };
    const best = {
      ...released('x', attributes, { sizeBytes: 1, seeders: 99_999, description: 'd' }),
    };
    const release = { ...best, metadata: { ...best.metadata, bio: 'b' } };
    const query = { category: 'movie', title: 'x' } as const;
    expect(relevanceOf(query, release, { priorities: { a: 100 } }).score).toBe(1000);
    const worst = released('y', {}, { seeders: 0 });
    expect(relevanceOf(query, worst, { priorities: { a: -100 } }).score).toBe(0);
  });

  it('keeps equals in the given order, and does not change the input', () => {
    const items = Object.freeze(
      Array.from({ length: 50 }, (_, index) => ({ release: released('Same'), index })),
    );
    const { weights } = DEFAULT_RANKING;
    const query = { ...MOVIE, aliases: [], year: null, language: null, pageSize: 25, cursor: null };
    const request = { query, preferences: {}, priorityOf: () => 0 };
    const ranked = createWeightedRanker(weights).rank(request, items);
    expect(ranked.map(({ item }) => item.index)).toEqual(items.map(({ index }) => index));
    expect(createWeightedRanker(weights).rank(request, [])).toEqual([]);
  });

  it('gives a release of another category nothing, but keeps it', () => {
    const game = released(MOVIE.title, {}, { category: 'game' });
    expect(relevanceOf(MOVIE, game)).toEqual({ score: 0, signals: {} });
  });

  it('takes bounded time for the largest page of hostile releases', () => {
    const unit = ['é', 'ab ', 'ﷺ', "a' "];
    const releases = Array.from({ length: 100 }, (_, index) => {
      const part = unit[index % unit.length] ?? 'a';
      return released(part.repeat(Math.floor(480 / part.length)), {
        languages: Array.from({ length: 50 }, () => 'not a tag '.repeat(9).trim()),
        genres: Array.from({ length: 50 }, () => 'g'),
      });
    });
    const query = {
      ...MOVIE,
      title: 'é'.repeat(200),
      aliases: Array.from({ length: 10 }, (_, index) => `${String(index)}${'ab '.repeat(66)}`),
      language: 'pt-BR',
    };
    const start = performance.now();
    expect(rank(query, releases)).toHaveLength(100);
    // Some tens of milliseconds; the limit leaves room for a busy machine.
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
