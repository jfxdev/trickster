// An external provider written only against the packed SDK. All data is synthetic.
import {
  artifactSchema,
  assertActive,
  defineProvider,
  ProviderError,
  providerManifestSchema,
  searchPageSchema,
} from '@trickster/sdk';

const HOST = 'files.external.example';
const INFO_HASH = 'b'.repeat(40);

const metadata = (name: string) => ({ name, description: null, bio: null, releaseDate: null });

export default defineProvider({
  manifest: providerManifestSchema.parse({
    manifestVersion: 1,
    id: 'external',
    version: '1.0.0',
    sdk: '^0.2.0',
    categories: ['movie'],
    capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
    allowedHosts: [HOST],
    ratePolicy: { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 },
    cachePolicy: { searchTtlSeconds: 60, emptyTtlSeconds: 10, healthTtlSeconds: 10 },
    configSchema: { type: 'object', additionalProperties: false },
    maintainers: [{ name: 'External author' }],
  }),

  async search(query, context) {
    assertActive(context);
    if (query.category !== 'movie') {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', 'Only movies');
    }
    if (query.cursor !== null) throw new ProviderError('INVALID_CURSOR', 'No pagination');
    const response = await context.scraper.fetch({ host: HOST, path: '/search' });
    const text = new TextDecoder().decode(response.body);
    if (text.startsWith('<')) throw new ProviderError('PARSE_FAILED', 'Unexpected response');
    return searchPageSchema.parse({
      items: (JSON.parse(text) as string[]).map((title, index) => ({
        ref: `external:${String(index)}`,
        category: 'movie',
        metadata: metadata(title),
        infoHash: INFO_HASH,
        sizeBytes: null,
        seeders: null,
      })),
    });
  },

  async resolve(ref, context) {
    assertActive(context);
    if (!/^external:\d+$/.test(ref)) {
      throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
    }
    await context.scraper.fetch({ host: HOST, path: '/item' });
    return artifactSchema.parse({
      type: 'magnet',
      uri: `magnet:?xt=urn:btih:${INFO_HASH}`,
      category: 'movie',
      metadata: metadata('External Reel'),
      infoHash: INFO_HASH,
      expiresAt: null,
    });
  },

  health(context) {
    assertActive(context);
    return Promise.resolve({ status: 'healthy' as const, checkedAt: context.clock.now() });
  },
});
