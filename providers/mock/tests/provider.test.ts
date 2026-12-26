import { createFakeContext, type FixtureRoute } from '@trickstarr/provider-testing';
import {
  cursor,
  releaseRef,
  searchQuerySchema,
  type JsonObject,
  type SearchQueryInput,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { manifest, mockProvider, type MockConfig } from '../src/index.js';
import { fixture, movieQuery, route } from './scenarios.js';

const context = (routes: readonly FixtureRoute[], config: JsonObject = {}) =>
  createFakeContext<MockConfig>({ manifest, routes, config });

const search = (input: SearchQueryInput, routes: readonly FixtureRoute[]) =>
  mockProvider.search(searchQuerySchema.parse(input), context(routes).context);

const body = (path: string, value: unknown): FixtureRoute => ({
  path,
  body: JSON.stringify(value),
});

describe('mock provider search', () => {
  it('keeps unknown values unknown and marks provenance', async () => {
    const result = await search(movieQuery, [route('/v1/search', 'search-movie-page1.json')]);
    const [complete, sparse] = result.items;

    expect(complete?.metadata.releaseDate).toBe('2021-03-14');
    expect(complete?.provenance['attributes.languages']).toBe('source');
    expect(sparse?.metadata.releaseDate).toBeNull();
    expect(sparse?.metadata.attributes).toEqual({ year: 2019 });
    expect(sparse?.sizeBytes).toBeNull();
    expect(sparse?.seeders).toBeNull();
    expect(sparse?.provenance).not.toHaveProperty('seeders');
    expect(result.total).toBe(3);
  });

  it.each([
    [{ category: 'series', title: 'copper', season: 1, episode: 2, year: 2022 }, 'search-series'],
    [{ category: 'game', title: 'tide' }, 'search-game'],
  ] as const)('searches %j', async (input, name) => {
    const fake = context([route('/v1/search', `${name}.json`)]);
    const result = await mockProvider.search(searchQuerySchema.parse(input), fake.context);

    expect(result.items).toHaveLength(1);
    expect(fake.scraper.requests[0]?.query).toMatchObject({ category: input.category });
    if (input.category === 'series') {
      expect(fake.scraper.requests[0]?.query).toMatchObject({
        season: '1',
        episode: '2',
        year: '2022',
      });
    }
  });

  it('limits the page size by configuration', async () => {
    const fake = context([route('/v1/search', 'search-movie-page1.json')], { maxResults: 1 });
    const result = await mockProvider.search(searchQuerySchema.parse(movieQuery), fake.context);

    expect(result.items).toHaveLength(1);
    expect(fake.scraper.requests[0]?.query?.['size']).toBe('1');
  });

  it('follows its own cursor', async () => {
    const result = await search({ ...movieQuery, cursor: cursor('mock:page:2') }, [
      route('/v1/search', 'search-movie-page2.json'),
    ]);

    expect(result.nextCursor).toBeUndefined();
  });

  it('distinguishes changed markup from an empty result', async () => {
    await expect(
      search(movieQuery, [route('/v1/search', 'search-changed.json')]),
    ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });

  it('rejects markup in source text', async () => {
    const page = JSON.parse(fixture('search-movie-page1.json')) as {
      results: { title: string }[];
    };
    const [first] = page.results;
    if (first) first.title = '<script>alert(1)</script>';

    await expect(search(movieQuery, [body('/v1/search', page)])).rejects.toMatchObject({
      code: 'PARSE_FAILED',
    });
  });

  it('reports a server error as unavailable', async () => {
    await expect(search(movieQuery, [{ path: '/v1/search', status: 503 }])).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });
});

describe('mock provider resolve and health', () => {
  it('reports a missing item', async () => {
    const fake = context([{ path: '/v1/items/gone', status: 404 }]);

    await expect(
      mockProvider.resolve(releaseRef('mock:v1:gone'), fake.context),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a detail page without a valid magnet', async () => {
    const item = JSON.parse(fixture('item-paper-lighthouse.json')) as object;
    const fake = context([body('/v1/items/paper-lighthouse', { ...item, magnet: 'https://x' })]);

    await expect(
      mockProvider.resolve(releaseRef('mock:v1:paper-lighthouse'), fake.context),
    ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });

  it('reports a degraded source', async () => {
    const fake = context([body('/v1/health', { status: 'degraded' })]);

    await expect(mockProvider.health(fake.context)).resolves.toEqual({
      status: 'degraded',
      checkedAt: fake.clock.now(),
    });
  });
});
