import { searchPageSchema, type JsonObject } from '@trickstarr/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isShareable } from '../../src/application/search/shareable.js';
import { fakeRelease, type FakeProvider } from '../../../../tests/support/fake-executor.js';
import { createHarness } from '../support/search.js';
import { createFakeShared, startCaches } from '../support/shared-store.js';

const ORDINARY: JsonObject = {
  imdbId: 'tt0111161',
  tmdbId: 278,
  year: 1994,
  genres: ['Drama'],
  languages: ['pt-BR', 'en'],
  edition: "Director's Cut",
  quality: '1080p',
  artworkUrl: 'https://art.example/t/p/w500/qJ2tW6WMUDux911r6m7haRef0WH.jpg',
};

const releaseWith = (attributes: JsonObject, metadata: object = {}) => {
  const release = fakeRelease('x', { attributes });
  return { ...release, metadata: { ...release.metadata, ...metadata } };
};
const shareable = (attributes: JsonObject, metadata: object = {}) =>
  isShareable(searchPageSchema.parse({ items: [releaseWith(attributes, metadata)] }));

describe('what may leave the process', () => {
  it('is a page of known fields with ordinary values', () => {
    expect(isShareable(searchPageSchema.parse({ items: [] }))).toBe(true);
    expect(shareable({})).toBe(true);
    expect(
      shareable(ORDINARY, {
        name: 'The.Shawshank.Redemption.1994.DUAL.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP',
        description: 'Two men: a story / of "hope" (1994).',
        bio: 'Áudio em português & inglês',
        releaseDate: '1994-09-23',
      }),
    ).toBe(true);
  });

  it.each<[string, JsonObject]>([
    ['a key of the provider', { 'a.note': 'harmless' }],
    ['a nested key of the provider', { 'a.extra': { deep: [{ x: 1 }] } }],
    ['a key the SDK does not know', { studio: 'x' }],
    ['a key of another category', { platform: 'pc' }],
    ['a known key with another type', { year: '1994?' }],
    ['a known key with structure', { quality: { p: 1080 } }],
    ['a link in a list', { genres: ['Drama', 'see https://a.example'] }],
    ['artwork with a query', { artworkUrl: 'https://art.example/a.jpg?w=1' }],
    ['artwork with an empty query', { artworkUrl: 'https://art.example/a.jpg?' }],
    ['artwork with a fragment', { artworkUrl: 'https://art.example/a.jpg#x' }],
    ['artwork with an escape', { artworkUrl: 'https://art.example/a%2Fb.jpg' }],
    ['artwork with parameters', { artworkUrl: 'https://art.example/a;v=1/b.jpg' }],
    ['artwork with a long identifier', { artworkUrl: `https://art.example/${'a1'.repeat(21)}` }],
  ])('is no page with %s', (_name, attributes) => {
    expect(shareable({ ...ORDINARY, ...attributes })).toBe(false);
  });

  it.each([
    'https://a.example/x',
    'at //cdn.example/x',
    'magnet:?xt=urn:btih:x',
    `id ${'Ab3'.repeat(16)}`,
  ])('is no page with the text "%s"', (text) => {
    for (const field of ['name', 'description', 'bio']) {
      expect(shareable({}, { [field]: text })).toBe(false);
    }
  });

  it('is no page with a single such release', () => {
    const items = [releaseWith(ORDINARY), { ...releaseWith({ 'a.b': 1 }), ref: 'y' }];
    expect(isShareable(searchPageSchema.parse({ items }))).toBe(false);
  });
});

describe('searching with a shared store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const searching = (release: ReturnType<typeof releaseWith>) => {
    const provider: FakeProvider = {
      manifest: { id: 'a' },
      search: () => ({ items: [release] }),
    };
    const shared = createFakeShared();
    const caches = startCaches(shared.store);
    const { search, executor, logger } = createHarness({
      providers: [provider],
      store: caches.store,
    });
    return { search, executor, logger, shared, ...caches };
  };

  it('returns the whole metadata wherever a page was cached', async () => {
    const custom = releaseWith({
      ...ORDINARY,
      artworkUrl: 'https://art.example/a.jpg?w=300',
      'a.nested': { list: [1, { deep: 'value' }] },
    });
    for (const release of [releaseWith(ORDINARY), custom]) {
      const { search, executor, evict, shared } = searching(release);
      const { items } = await search();
      expect(items[0]?.release.metadata).toEqual(release.metadata);
      expect((await search()).items).toEqual(items);
      expect(executor.calls).toHaveLength(1);
      expect(shared.values.size).toBe(release === custom ? 0 : 1);

      // Then it comes from the shared store or from the source, and nobody can tell.
      await evict();
      expect((await search()).items).toEqual(items);
      expect(executor.calls).toHaveLength(release === custom ? 2 : 1);
    }
  });

  it('shares nothing that anyone else can read, and logs nothing about it', async () => {
    const { search, shared, logger } = searching(releaseWith(ORDINARY));
    await search();
    const [[key, value] = ['', '']] = shared.values;
    expect(key + value).not.toMatch(/paper|shawshank|drama|art\.example|"ref"/i);
    expect(JSON.stringify(logger.entries)).not.toMatch(/paper|art\.example/);
  });

  it('keeps nothing at all that looks like a credential', async () => {
    const secret = 'https://art.example/a.jpg?token=hunter2';
    const { search, executor, shared, local, logger } = searching(
      releaseWith({ 'a.nested': [{ link: secret }] }),
    );
    for (let index = 0; index < 2; index += 1) {
      const { items } = await search();
      // The answer is complete all the same.
      expect(JSON.stringify(items)).toContain(secret);
    }
    expect(executor.calls).toHaveLength(2);
    expect(shared.values.size + local.stats().entries).toBe(0);
    expect(JSON.stringify(logger.entries)).not.toContain('hunter2');
  });
});
