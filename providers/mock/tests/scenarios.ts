import {
  readFixture,
  type ConformanceScenarios,
  type FixtureRoute,
} from '@trickstarr/provider-testing';

export const fixture = (name: string): string =>
  readFixture(new URL(`../fixtures/${name}`, import.meta.url));

export const route = (
  path: string,
  name: string,
  query?: Record<string, string>,
): FixtureRoute => ({
  path,
  body: fixture(name),
  ...(query === undefined ? {} : { query }),
});

export const movieQuery = { category: 'movie', title: 'paper' } as const;

const page = (number: string): Record<string, string> => ({
  category: 'movie',
  title: 'paper',
  page: number,
  size: '25',
});

export const scenarios: ConformanceScenarios = {
  search: { query: movieQuery, routes: [route('/v1/search', 'search-movie-page1.json')] },
  empty: { query: movieQuery, routes: [route('/v1/search', 'search-empty.json')] },
  malformed: { query: movieQuery, routes: [route('/v1/search', 'search-malformed.html')] },
  resolve: { routes: [route('/v1/items/paper-lighthouse', 'item-paper-lighthouse.json')] },
  health: { routes: [route('/v1/health', 'health.json')] },
  pagination: {
    routes: [
      route('/v1/search', 'search-movie-page1.json', page('1')),
      route('/v1/search', 'search-movie-page2.json', page('2')),
    ],
  },
};
