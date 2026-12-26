import { describeProviderConformance } from '@trickstarr/provider-testing';
import { describe, it } from 'vitest';
import provider from './provider.js';

// Invented, like the host. The magnet link leads nowhere.
const film = {
  id: 'paper-lighthouse',
  title: 'The Paper Lighthouse',
  year: 2021,
  magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
};
const query = { category: 'movie', title: 'paper' } as const;
const films = (body: string) => [{ path: '/films', query: { title: 'paper' }, body }];

describeProviderConformance({ describe, it }, provider, {
  search: { query, routes: films(JSON.stringify([film])) },
  empty: { query, routes: films('[]') },
  malformed: { query, routes: films('<html>') },
  resolve: { routes: [{ path: `/films/${film.id}`, body: JSON.stringify(film) }] },
  health: { routes: [{ path: '/status', body: '{}' }] },
});
