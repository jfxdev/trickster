// Runs the packed conformance toolkit against the bundled plugin.
import { readFileSync } from 'node:fs';
import { runProviderChecks } from '@trickstarr/provider-testing';
import provider from './plugin.mjs';

const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
const query = { category: 'movie', title: 'paper', pageSize: 2 };
const search = (body, number = '1') => ({
  path: '/search',
  query: { q: 'paper', page: number },
  body,
});
const first = search(fixture('search-page1.json'));
const { items } = JSON.parse(first.body);

const results = await runProviderChecks(provider, {
  search: { query, routes: [first] },
  empty: { query, routes: [search('{"items":[]}')] },
  malformed: { query, routes: [search('<html>')] },
  resolve: {
    routes: [
      { path: `/items/${items[0].slug}.json`, body: JSON.stringify(items[0]) },
      { path: `/items/${items[0].slug}.torrent`, body: fixture('reel.torrent') },
    ],
  },
  health: { routes: [] },
  pagination: { routes: [first, search(fixture('search-page2.json'), '2')] },
});

const failed = results.filter((result) => result.status === 'failed');
if (failed.length > 0) {
  console.error(failed);
  process.exit(1);
}
console.log(`Conformance: ${results.length} checks passed`);
