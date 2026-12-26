import { createFakeClock } from '@trickstarr/provider-testing';
import {
  ATTRIBUTE_LIMITS,
  releaseCandidateSchema,
  searchPageSchema,
  searchQuerySchema,
  type JsonObject,
  type SearchField,
  type SearchQueryInput,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { createCounters } from '../../src/application/instrumentation.js';
import { createCursorCodec } from '../../src/application/search/cursor.js';
import { matches } from '../../src/application/search/filters.js';
import { normalizeDescribed, normalizePage } from '../../src/application/search/normalize.js';
import { canonicalQuery } from '../../src/application/search/plan.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { sampleManifest } from '../../../../tests/support/sample-provider.js';
import { sealerWith } from '../support/search.js';

const candidate = (attributes: JsonObject, overrides: Parameters<typeof fakeRelease>[1] = {}) =>
  releaseCandidateSchema.parse(fakeRelease('r', { attributes, ...overrides }));

describe('normalization', () => {
  const normalized = (category: 'movie' | 'series' | 'game', attributes: JsonObject) =>
    normalizeDescribed(candidate(attributes, { category })).metadata.attributes;

  it('gives recognized values one spelling', () => {
    expect(
      normalized('series', {
        languages: ['PT_br', 'pt-BR', 'EN', 'zh-hant-tw', 'es-419'],
        quality: '1080P',
        season: '01',
        episode: '7',
        year: '2021',
        tmdbId: '42',
        imdbId: 'TT0123456',
      }),
    ).toEqual({
      languages: ['pt-BR', 'en', 'zh-Hant-TW', 'es-419'],
      quality: '1080p',
      season: 1,
      episode: 7,
      year: 2021,
      tmdbId: 42,
      imdbId: 'tt0123456',
    });
    for (const quality of ['4K', 'UHD', '4K UHD']) {
      expect(normalized('movie', { quality })).toEqual({ quality: '2160p' });
    }
  });

  it('leaves everything it does not recognize as it is', () => {
    const attributes = {
      languages: ['Português (Brasil)', 7, 'dual audio'],
      quality: 'WEB-DL HD',
      year: 'about 1999',
      imdbId: null,
      season: '01',
      genres: ['Drama', 'drama'],
      'mock.rank': { deep: ['4K'] },
    };
    expect(normalized('movie', attributes)).toEqual(attributes);
    expect(normalized('game', { languages: 'pt_br', quality: 1080 })).toEqual({
      languages: 'pt_br',
      quality: 1080,
    });
  });

  it('keeps the spelling of the source if another one would exceed the size limit', () => {
    const quality = '4K';
    const filler = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`t${String(index)}`, 'x'.repeat(2000)]),
    );
    const size = Buffer.byteLength(JSON.stringify({ ...filler, last: '', quality }));
    const full = { ...filler, last: 'x'.repeat(ATTRIBUTE_LIMITS.maxBytes - size), quality };
    expect(normalized('movie', full)).toEqual(full);
    const { last, ...rest } = full;
    expect(normalized('movie', { ...rest, last: last.slice(3) })).toHaveProperty(
      'quality',
      '2160p',
    );
  });

  it('keeps known metadata, invents none and drops empty provenance', () => {
    const input = releaseCandidateSchema.parse({
      ...fakeRelease('r', { infoHash: 'AB'.repeat(20), sizeBytes: 5 }),
      metadata: {
        name: 'Paper',
        description: 'About paper.',
        bio: null,
        releaseDate: '2021-03-04',
        attributes: {},
      },
      provenance: {
        name: 'source',
        sizeBytes: 'inferred',
        bio: 'unknown',
        'attributes.x': 'unknown',
      },
    });
    expect(normalizeDescribed(input)).toEqual({
      ...input,
      provenance: { name: 'source', sizeBytes: 'inferred' },
    });
    expect(input.infoHash).toBe('ab'.repeat(20));
  });

  it('measures a page and refuses one that is too large', () => {
    const page = searchPageSchema.parse({
      items: [fakeRelease('é1'.replace('é', 'e')), fakeRelease('e2')],
      nextCursor: 'n',
      total: 9,
    });
    const sized = normalizePage(page);
    const bytes = page.items.reduce(
      (sum, item) => sum + Buffer.byteLength(JSON.stringify(normalizeDescribed(item))),
      0,
    );
    expect(sized).toMatchObject({ bytes, page: { nextCursor: 'n', total: 9 } });
    expect(normalizePage(page, bytes)).toBeDefined();
    expect(normalizePage(page, bytes - 1)).toBeUndefined();
  });
});

describe('filters for fields a provider does not support', () => {
  const check = (
    query: Partial<SearchQueryInput>,
    attributes: JsonObject,
    searchFields: readonly SearchField[] = [],
    releaseDate: string | null = null,
  ) => {
    const parsed = searchQuerySchema.parse({ category: 'series', title: 'a', ...query });
    const release = candidate(attributes, {
      category: parsed.category,
      metadata: { name: 'a', description: null, bio: null, releaseDate, attributes },
    });
    const { capabilities } = sampleManifest();
    return matches(
      release,
      parsed,
      sampleManifest({ capabilities: { ...capabilities, searchFields: [...searchFields] } }),
    );
  };

  it.each<[Partial<SearchQueryInput>, JsonObject, boolean]>([
    [{ year: 2021 }, { year: 2021 }, true],
    [{ year: 2021 }, { year: 2020 }, false],
    [{ year: 2021 }, {}, true],
    [{ year: 2021 }, { year: 'unknown' }, true],
    [{ season: 1 }, { season: 2 }, false],
    [{ season: 1, episode: 2 }, { season: 1 }, true],
    [{ season: 1, episode: 2 }, { season: 1, episode: 3 }, false],
    [{ language: 'pt-BR' }, { languages: ['en', 'pt-BR'] }, true],
    [{ language: 'pt-BR' }, { languages: ['pt'] }, true],
    [{ language: 'pt' }, { languages: ['pt-PT'] }, true],
    [{ language: 'pt-BR' }, { languages: ['pt-PT'] }, false],
    [{ language: 'pt-BR' }, { languages: ['en'] }, false],
    [{ language: 'zh-Hant' }, { languages: ['zh-Hant-TW'] }, true],
    [{ language: 'zh-TW' }, { languages: ['zh-Hant'] }, true],
    [{ language: 'zh-Hant-TW' }, { languages: ['zh-TW'] }, true],
    [{ language: 'zh-Hans' }, { languages: ['zh-Hant-TW'] }, false],
    [{ language: 'zh-Hant-HK' }, { languages: ['zh-Hant-TW'] }, false],
    [{ language: 'es-419' }, { languages: ['es-ES'] }, false],
    [{ language: 'pt-BR' }, { languages: [] }, true],
    [{ language: 'pt-BR' }, {}, true],
    [{ category: 'movie', year: 2021 }, { season: 9 }, true],
  ])('%j on %j: %s', (query, attributes, kept) => {
    expect(check(query, attributes)).toBe(kept);
  });

  it('takes the year from the release date if it is not stated', () => {
    expect(check({ year: 2021 }, {}, [], '2021-01-01')).toBe(true);
    expect(check({ year: 2021 }, {}, [], '2020-12-31')).toBe(false);
    expect(check({ year: 2021 }, { year: 2021 }, [], '2020-12-31')).toBe(true);
  });

  it('trusts a provider that supports the field', () => {
    const fields: SearchField[] = ['year', 'season', 'episode', 'language'];
    const query = { year: 2021, season: 1, episode: 1, language: 'en' };
    const other = { year: 1999, season: 2, episode: 2, languages: ['fr'] };
    expect(check(query, other, fields)).toBe(true);
    expect(check(query, other)).toBe(false);
  });
});

describe('canonicalQuery', () => {
  it('differs for every field that matters', () => {
    const base = { category: 'series', title: 'a' } as const;
    const variants: SearchQueryInput[] = [
      base,
      { ...base, title: 'b' },
      { ...base, aliases: ['b'] },
      { ...base, year: 2000 },
      { ...base, language: 'pt-BR' },
      { ...base, language: 'pt-PT' },
      { ...base, season: 1 },
      { ...base, episode: 1 },
      { ...base, pageSize: 10 },
      { ...base, cursor: 'c' },
      { category: 'movie', title: 'a' },
    ];
    const keys = variants.map((query) => canonicalQuery(searchQuerySchema.parse(query)));
    expect(new Set(keys).size).toBe(variants.length);
  });
});

describe('cursor codec', () => {
  const continuation = {
    sources: [
      { id: 'a', cursor: 'secret-cursor', offset: 2, position: 7, failures: 0, visited: ['v'] },
    ],
    returned: 1,
    seen: ['s'],
  };
  const setup = (key = 1, clock = createFakeClock()) => ({
    clock,
    codec: createCursorCodec({ sealer: sealerWith(key), clock, ttlSeconds: 60 }),
  });

  it('returns what it was given, and does not show it', () => {
    const { codec } = setup();
    const token = codec.encode('q', continuation);
    expect(token).toMatch(/^[\w-]+$/);
    expect(Buffer.from(token, 'base64url').toString('latin1')).not.toContain('secret-cursor');
    expect(codec.decode('q', token)).toMatchObject(continuation);
  });

  it('works after a restart with the same key only', () => {
    const { codec, clock } = setup();
    const token = codec.encode('q', continuation);
    expect(setup(1, clock).codec.decode('q', token)).toMatchObject(continuation);
    expect(() => setup(2, clock).codec.decode('q', token)).toThrow(
      expect.objectContaining({ code: 'INVALID_CURSOR' }),
    );
  });

  it('rejects a cursor with any character changed', () => {
    const { codec } = setup();
    const token = codec.encode('q', continuation);
    // The last character carries unused bits, so it is left out.
    for (let index = 0; index < token.length - 1; index += 1) {
      const other = token[index] === 'A' ? 'B' : 'A';
      const forged = token.slice(0, index) + other + token.slice(index + 1);
      expect(() => codec.decode('q', forged)).toThrow('not valid');
    }
  });

  it.each(['', 'short', 'not base64!', 'A'.repeat(100), 'A'.repeat(2_000_000)])(
    'rejects foreign text (case %#)',
    (token) => {
      expect(() => setup().codec.decode('q', token)).toThrow('not valid');
    },
  );

  it('rejects the format of another server version', () => {
    const token = sealerWith(1).seal(JSON.stringify({ format: 1 }));
    expect(() => setup().codec.decode('q', token)).toThrow('not valid');
  });

  it('expires, and belongs to one search', () => {
    const { codec, clock } = setup();
    const token = codec.encode('q', continuation);
    expect(() => codec.decode('other', token)).toThrow(
      expect.objectContaining({ code: 'CURSOR_MISMATCH' }),
    );
    clock.advance(60_000);
    expect(() => codec.decode('q', token)).toThrow(
      expect.objectContaining({ code: 'EXPIRED_CURSOR' }),
    );
  });
});

describe('counters', () => {
  it('adds up events and durations', () => {
    const counters = createCounters();
    const search = { type: 'search', outcome: 'partial', results: 3, duplicates: 1 } as const;
    counters.record({ ...search, continued: false, durationMs: 5 });
    counters.record({ ...search, continued: true, durationMs: 9 });
    counters.record({ type: 'refused-search', reason: 'overloaded' });
    counters.record({ type: 'truncated', providerId: 'a', reason: 'depth-limit' });
    counters.record({ type: 'shared-cache-unavailable' });
    expect(counters.snapshot()).toEqual({
      counts: {
        'search/first/partial': 1,
        'search/next/partial': 1,
        'search-results': 6,
        'search-duplicates': 2,
        'refused-search/overloaded': 1,
        'truncated/a/depth-limit': 1,
        'shared-cache-unavailable': 1,
      },
      durations: { search: { count: 2, totalMs: 14, maxMs: 9 } },
    });
  });
});
