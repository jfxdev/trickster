import { providerManifestSchema, type JsonObject, type ProviderManifest } from '@trickstarr/sdk';
import { z } from 'zod';
import { configSchema } from './schemas.js';

/** A reserved name that never resolves: this provider only works against fixtures. */
export const MOCK_HOST = 'catalog.mock.example';
export const MAX_PAGE_SIZE = 50;

export const manifest: ProviderManifest = providerManifestSchema.parse({
  manifestVersion: 1,
  id: 'mock',
  version: '0.2.0',
  sdk: '^0.2.0',
  categories: ['movie', 'series', 'game'],
  capabilities: {
    transports: ['http'],
    pagination: { mode: 'cursor', maxPageSize: MAX_PAGE_SIZE },
    searchFields: ['year', 'season', 'episode'],
  },
  allowedHosts: [MOCK_HOST],
  ratePolicy: { requestsPerSecond: 1, burst: 2, maxConcurrency: 1 },
  cachePolicy: { searchTtlSeconds: 300, emptyTtlSeconds: 30, healthTtlSeconds: 30 },
  configSchema: z.toJSONSchema(configSchema, { io: 'input' }) as JsonObject,
  maintainers: [{ name: 'Trickstarr maintainers' }],
});
