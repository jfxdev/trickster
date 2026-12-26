import { describe, expect, it } from 'vitest';
import {
  artifactMetadataSchema,
  artifactSchema,
  containsHtml,
  cursor,
  MAX_TORRENT_BYTES,
  provenanceOf,
  providerHealthSchema,
  readAttributes,
  readBoundedJson,
  releaseCandidateSchema,
  releaseRef,
  releaseSchema,
  sanitizeText,
  scraperRequestSchema,
  searchPageSchema,
  searchQuerySchema,
} from '@trickstarr/sdk';

const HASH = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
const metadata = { name: 'Invented Title', description: null, bio: null, releaseDate: null };
const candidate = {
  ref: 'x:1',
  category: 'movie',
  metadata,
  infoHash: HASH,
  sizeBytes: null,
  seeders: null,
};

const attributes = (value: unknown) =>
  artifactMetadataSchema.safeParse({ ...metadata, attributes: value });

describe('search query', () => {
  it('applies defaults and freezes the result', () => {
    const query = searchQuerySchema.parse({ category: 'series', title: '  Copper Valley ' });
    expect(query).toEqual({
      category: 'series',
      title: 'Copper Valley',
      aliases: [],
      year: null,
      language: null,
      pageSize: 25,
      cursor: null,
      season: null,
      episode: null,
    });
    expect(Object.isFrozen(query)).toBe(true);
  });

  it.each([
    { category: 'movie', title: 'a', season: 1 },
    { category: 'music', title: 'a' },
    { category: 'movie', title: '' },
    { category: 'movie', title: '<b>a</b>' },
    { category: 'movie', title: 'a', pageSize: 101 },
    { category: 'movie', title: 'a', language: 'portuguese' },
    { category: 'movie', title: 'a', cursor: 'has space' },
  ])('rejects %j', (input) => {
    expect(searchQuerySchema.safeParse(input).success).toBe(false);
  });

  it('accepts language tags', () => {
    for (const language of ['pt-BR', 'en', 'zh-Hant-TW', 'es-419']) {
      expect(searchQuerySchema.parse({ category: 'game', title: 'a', language }).language).toBe(
        language,
      );
    }
  });
});

describe('text', () => {
  it('removes control and bidirectional characters', () => {
    expect(sanitizeText(' a\u0000b\u202Ec\uFEFF\n ')).toBe('abc');
  });

  it('detects markup but not ordinary punctuation', () => {
    expect(containsHtml('<img src=x>')).toBe(true);
    expect(containsHtml('<!-- x -->')).toBe(true);
    expect(containsHtml('I <3 films, 2 < 3')).toBe(false);
  });
});

describe('artifact metadata', () => {
  it('requires every key, even when unknown', () => {
    expect(artifactMetadataSchema.safeParse({ name: 'a' }).success).toBe(false);
    expect(artifactMetadataSchema.parse(metadata).attributes).toEqual({});
  });

  it.each(['2021-02-30', '2021', '2021-1-1', '01/02/2021'])('rejects the date %s', (date) => {
    expect(artifactMetadataSchema.safeParse({ ...metadata, releaseDate: date }).success).toBe(
      false,
    );
  });

  it('preserves unknown attributes through a round trip, sanitized and frozen', () => {
    const parsed = artifactMetadataSchema.parse({
      ...metadata,
      attributes: { 'mock.rank': [1, true, null, { nested: 'a\u202Eb' }] },
    });
    expect(parsed.attributes).toEqual({ 'mock.rank': [1, true, null, { nested: 'ab' }] });
    expect(Object.isFrozen(parsed.attributes['mock.rank'])).toBe(true);
    expect(artifactMetadataSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${String(i)}`, i]));
  const large = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [`k${String(i)}`, 'x'.repeat(1000)]),
  );

  it.each([
    ['a non-object', [1]],
    ['null', null],
    ['a prototype key', JSON.parse('{"__proto__": 1}') as unknown],
    ['a constructor key', { nested: { constructor: 1 } }],
    ['a cycle', cyclic],
    ['deep nesting', deep],
    ['too many keys', many],
    ['too many bytes', large],
    ['a long string', { a: 'x'.repeat(2001) }],
    ['a long array', { a: Array.from({ length: 201 }, () => 1) }],
    ['a sparse array', { a: new Array(2) }],
    ['a class instance', { a: new Date() }],
    ['a function', { a: () => 1 }],
    ['a non-finite number', { a: Number.NaN }],
    ['markup', { a: '<p>raw</p>' }],
    ['a credential key', { 'mock.api_key': 'x' }],
    ['a nested credential key', { a: { Authorization: 'x' } }],
    ['a canonical field', { seeders: 3 }],
    ['an empty key', { '': 1 }],
    ['a markup key', { '<b>': 1 }],
  ])('rejects attributes with %s', (_name, value) => {
    expect(attributes(value).success).toBe(false);
  });

  it('copies the items of an array, whatever its iterator says', () => {
    const list = Object.assign([1], { [Symbol.iterator]: () => [1, 2, 3].values() });
    expect(attributes({ a: list }).data?.attributes).toEqual({ a: [1] });
  });

  it('reads recommended attributes and ignores wrong types', () => {
    const map = {
      year: 2020,
      tmdbId: 'not a number',
      languages: ['pt-BR'],
      season: 1,
      platform: 'linux',
      artworkUrl: 'https://art.example/a.png',
      custom: 1,
    };
    expect(readAttributes('series', map)).toEqual({
      year: 2020,
      languages: ['pt-BR'],
      season: 1,
      artworkUrl: 'https://art.example/a.png',
    });
    expect(readAttributes('game', map).platform).toBe('linux');
    expect(readAttributes('movie', { artworkUrl: 'https://u:p@art.example/' })).toEqual({});
    expect(readAttributes('movie', { artworkUrl: 'http://art.example/' })).toEqual({});
  });

  const generous = {
    maxDepth: 10,
    maxKeys: 1000,
    maxArrayLength: 1000,
    maxStringLength: 1000,
    maxBytes: 10_000,
  };

  it.each([
    [null],
    [[]],
    [{}],
    [[1, -0, 1e21, 0.5, true, null]],
    [{ a: 'quote " and \\ and \n', ключ: ['日本', '😀', '\uD800'], c: { d: {}, e: [[], [{}]] } }],
  ])('counts exactly the bytes of %j', (value) => {
    const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(readBoundedJson(value, { ...generous, maxBytes: size }).ok).toBe(true);
    expect(readBoundedJson(value, { ...generous, maxBytes: size - 1 })).toEqual({
      ok: false,
      issue: 'value is too large',
    });
  });

  it('stops reading as soon as the byte budget is spent', () => {
    let visited = 0;
    const counted = {
      get a() {
        visited += 1;
        return 'x'.repeat(100);
      },
    };
    // Small in memory, but 200^4 objects when written out.
    let shared: unknown = counted;
    for (let level = 0; level < 4; level += 1) shared = Array.from({ length: 200 }, () => shared);
    expect(readBoundedJson(shared, generous)).toEqual({ ok: false, issue: 'value is too large' });
    expect(visited).toBeLessThan(100);
  });

  it('reports limits from the bounded reader', () => {
    const limits = {
      maxDepth: 2,
      maxKeys: 2,
      maxArrayLength: 2,
      maxStringLength: 2,
      maxBytes: 100,
    };
    expect(readBoundedJson({ a: 'ab' }, limits)).toEqual({ ok: true, value: { a: 'ab' } });
    expect(readBoundedJson({ a: 'abc' }, limits)).toEqual({
      ok: false,
      issue: 'string is too long',
    });
    expect(() =>
      readBoundedJson(
        {
          get a(): never {
            throw new TypeError('boom');
          },
        },
        limits,
      ),
    ).toThrow(TypeError);
  });
});

describe('releases', () => {
  it('normalizes the infohash and defaults provenance to unknown', () => {
    const release = releaseCandidateSchema.parse(candidate);
    expect(release.infoHash).toBe(HASH.toLowerCase());
    expect(provenanceOf(release, 'name')).toBe('unknown');
  });

  it('records provenance for present values', () => {
    const release = releaseCandidateSchema.parse({
      ...candidate,
      sizeBytes: 0,
      seeders: 0,
      metadata: { ...metadata, attributes: { year: 2020 } },
      provenance: {
        name: 'source',
        description: 'unknown',
        infoHash: 'source',
        sizeBytes: 'source',
        seeders: 'inferred',
        'attributes.year': 'inferred',
      },
    });
    expect(provenanceOf(release, 'attributes.year')).toBe('inferred');
  });

  it.each([
    { description: 'source' },
    { seeders: 'source' },
    { sizeBytes: 'inferred' },
    { 'attributes.year': 'source' },
    { nonsense: 'source' },
    { name: 'guessed' },
  ])('rejects the provenance %j', (provenance) => {
    expect(releaseCandidateSchema.safeParse({ ...candidate, provenance }).success).toBe(false);
  });

  it('requires canonical fields and publishes application ownership', () => {
    expect(releaseCandidateSchema.safeParse({ ...candidate, seeders: undefined }).success).toBe(
      false,
    );
    const fields = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'ref'));
    expect(releaseSchema.parse({ ...fields, id: 'public', providerId: 'mock' }).providerId).toBe(
      'mock',
    );
  });

  it('bounds search pages', () => {
    expect(searchPageSchema.parse({ items: [candidate] }).nextCursor).toBeUndefined();
    expect(
      searchPageSchema.parse({ items: [], nextCursor: cursor('c:1'), total: 0 }).nextCursor,
    ).toBe('c:1');
    expect(
      searchPageSchema.safeParse({ items: Array.from({ length: 101 }, () => candidate) }).success,
    ).toBe(false);
    expect(() => releaseRef('')).toThrow();
  });
});

describe('artifacts', () => {
  const base = { category: 'movie', metadata, infoHash: null, expiresAt: null };
  const magnet = (uri: string) => artifactSchema.safeParse({ ...base, type: 'magnet', uri });

  it.each([
    `magnet:?xt=urn:btih:${HASH}`,
    `magnet:?dn=a&xt=urn:btih:${'A'.repeat(32)}`,
    `magnet:?xt=urn:btmh:1220${'a'.repeat(64)}`,
  ])('accepts %s', (uri) => {
    expect(magnet(uri).success).toBe(true);
  });

  it.each(['https://files.example/a.torrent', 'magnet:?dn=a', 'magnet:?xt=urn:sha1:abc'])(
    'rejects %s',
    (uri) => {
      expect(magnet(uri).success).toBe(false);
    },
  );

  it('accepts only bounded torrent metadata', () => {
    const torrent = (bytes: unknown) =>
      artifactSchema.safeParse({ ...base, type: 'torrent', bytes }).success;
    expect(torrent(new Uint8Array([100, 101]))).toBe(true);
    expect(torrent(new Uint8Array())).toBe(false);
    expect(torrent(new Uint8Array(MAX_TORRENT_BYTES + 1))).toBe(false);
    expect(torrent('d8:announce')).toBe(false);
  });

  it('does not carry candidate-only fields in provenance', () => {
    const result = artifactSchema.safeParse({
      ...base,
      type: 'magnet',
      uri: `magnet:?xt=urn:btih:${HASH}`,
      provenance: { seeders: 'unknown' },
    });
    expect(result.success).toBe(false);
  });
});

describe('boundary schemas', () => {
  it.each(['//evil.example/x', 'relative', '/a?b=1', '/a#b', '/a\\b', '/a b'])(
    'rejects the path %s',
    (path) => {
      expect(scraperRequestSchema.safeParse({ host: 'a.example', path }).success).toBe(false);
    },
  );

  it('validates health results', () => {
    expect(providerHealthSchema.safeParse({ status: 'blocked', checkedAt: 1 }).success).toBe(false);
    expect(
      providerHealthSchema.parse({
        status: 'degraded',
        checkedAt: 1,
        retry: { retryAfterMs: 5 },
      }).retry,
    ).toEqual({ retryAfterMs: 5 });
  });
});
