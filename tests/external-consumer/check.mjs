// Runs the packed conformance toolkit against the bundled plugin.
import { runProviderChecks } from '@trickster/provider-testing';
import provider from './plugin.mjs';

const query = { category: 'movie', title: 'reel' };
const search = (body) => [{ path: '/search', body }];
const results = await runProviderChecks(provider, {
  search: { query, routes: search('["External Reel"]') },
  empty: { query, routes: search('[]') },
  malformed: { query, routes: search('<html>') },
  resolve: { routes: [{ path: '/item' }] },
  health: { routes: [] },
});

const failed = results.filter((result) => result.status === 'failed');
if (failed.length > 0) {
  console.error(failed);
  process.exit(1);
}
console.log(`Conformance: ${results.length} checks passed`);
