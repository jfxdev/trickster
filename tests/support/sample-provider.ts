import type { ConformanceScenarios } from '@trickstarr/provider-testing';
import {
  artifactSchema,
  assertActive,
  defineProvider,
  ProviderError,
  providerManifestSchema,
  searchPageSchema,
  type Provider,
  type ProviderManifest,
  type ProviderManifestInput,
} from '@trickstarr/sdk';

export const SAMPLE_HOST = 'files.sample.example';
const INFO_HASH = 'a'.repeat(40);

export const sampleManifestInput: ProviderManifestInput = {
  manifestVersion: 1,
  id: 'sample',
  version: '1.0.0',
  sdk: '^0.2.0',
  categories: ['movie'],
  capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
  allowedHosts: [SAMPLE_HOST],
  ratePolicy: { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 },
  cachePolicy: { searchTtlSeconds: 60, emptyTtlSeconds: 10, healthTtlSeconds: 10 },
  configSchema: { type: 'object', additionalProperties: false },
  maintainers: [{ name: 'Tests' }],
};

export function sampleManifest(overrides: Partial<ProviderManifestInput> = {}): ProviderManifest {
  return providerManifestSchema.parse({ ...sampleManifestInput, ...overrides });
}

const metadata = (name: string) => ({
  name,
  description: 'Synthetic sample release.',
  bio: null,
  releaseDate: null,
  attributes: { edition: 'first' },
});

/** A second, deliberately small provider. Overrides let tests break one behavior at a time. */
export function sampleProvider(overrides: Partial<Provider> = {}): Provider {
  const base: Provider = {
    manifest: sampleManifest(),
    async search(query, context) {
      assertActive(context);
      if (query.category !== 'movie') {
        throw new ProviderError('UNSUPPORTED_CAPABILITY', 'Only movies');
      }
      if (query.cursor !== null) throw new ProviderError('INVALID_CURSOR', 'No pagination');
      const response = await context.scraper.fetch({ host: SAMPLE_HOST, path: '/search' });
      let titles: unknown;
      try {
        titles = JSON.parse(new TextDecoder().decode(response.body));
      } catch {
        throw new ProviderError('PARSE_FAILED', 'Unexpected response');
      }
      return searchPageSchema.parse({
        items: (titles as string[]).map((title, index) => ({
          ref: `sample:${String(index)}`,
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
      if (!/^sample:\d+$/.test(ref)) {
        throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
      }
      await context.scraper.fetch({ host: SAMPLE_HOST, path: '/item' });
      return artifactSchema.parse({
        type: 'magnet',
        uri: `magnet:?xt=urn:btih:${INFO_HASH}`,
        category: 'movie',
        metadata: metadata('Sample Reel'),
        infoHash: INFO_HASH,
        expiresAt: null,
      });
    },
    health(context) {
      assertActive(context);
      return Promise.resolve({ status: 'healthy', checkedAt: context.clock.now() });
    },
  };
  return defineProvider({ ...base, ...overrides });
}

const titles = (list: readonly string[]) => [{ path: '/search', body: JSON.stringify(list) }];

export const sampleScenarios: ConformanceScenarios = {
  search: { query: { category: 'movie', title: 'reel' }, routes: titles(['Sample Reel']) },
  empty: { query: { category: 'movie', title: 'nothing' }, routes: titles([]) },
  malformed: {
    query: { category: 'movie', title: 'reel' },
    routes: [{ path: '/search', body: '<html>' }],
  },
  resolve: { routes: [{ path: '/item' }] },
  health: { routes: [] },
};
