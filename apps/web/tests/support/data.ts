import type {
  ApiErrorBody,
  ReleaseDto,
  ResolutionDto,
  SearchResponseDto,
  ServiceStatusDto,
  SessionStateDto,
} from '@trickstarr/server/contract';
import type { Provider, ProviderReport } from '../../src/api/endpoints.js';
import type { Plugin, Plugins, Preview } from '../../src/api/plugins.js';

// Complete answers of the server, so that a test names only what it is about.

export const SIGNED_IN: SessionStateDto = {
  authenticated: true,
  csrfToken: 'token-1',
  expiresAt: '2026-01-01T12:00:00.000Z',
};
export const SIGNED_OUT: SessionStateDto = {
  authenticated: false,
  csrfToken: null,
  expiresAt: null,
};

export const status = (more: Partial<ServiceStatusDto> = {}): ServiceStatusDto => ({
  ready: true,
  version: '1.2.3',
  sdkVersion: '0.2.0',
  startedAt: '2026-01-01T10:00:00.000Z',
  safeMode: false,
  pluginMode: 'manual',
  ...more,
});

export const provider = (id: string, more: Partial<Provider> = {}): Provider => ({
  id,
  version: '1.0.0',
  categories: ['movie', 'series', 'game'],
  searchFields: ['year'],
  pagination: { mode: 'none', maxPageSize: null },
  lifecycle: 'ready',
  health: 'healthy',
  retryAfterMs: null,
  deprecation: null,
  ...more,
});

export const release = (name: string, more: Partial<ReleaseDto> = {}): ReleaseDto => ({
  id: `id of ${name}`,
  guid: `guid of ${name}`,
  category: 'movie',
  provider: { id: 'archive', version: '1.0.0' },
  metadata: { name, description: null, bio: null, releaseDate: null, attributes: {} },
  provenance: {},
  identity: { status: 'unknown' },
  infoHash: null,
  sizeBytes: null,
  seeders: null,
  stale: false,
  relevance: { score: 512.4, signals: {} },
  alternatives: [],
  ...more,
});

export const report = (id: string, more: Partial<ProviderReport> = {}): ProviderReport => ({
  provider: { id, version: '1.0.0' },
  status: 'ok',
  error: null,
  releases: 1,
  hasMore: false,
  truncated: null,
  ...more,
});

export const results = (
  items: readonly ReleaseDto[],
  more: Partial<SearchResponseDto> = {},
): SearchResponseDto => ({
  items: [...items],
  nextCursor: null,
  partial: false,
  stale: false,
  providers: [report('archive', { releases: items.length })],
  ...more,
});

const HASH = 'a'.repeat(40);

export const resolution = (more: Partial<ResolutionDto> = {}): ResolutionDto => ({
  guid: 'guid of Paper',
  provider: { id: 'archive', version: '1.0.0' },
  artifact: {
    type: 'magnet',
    uri: `magnet:?xt=urn:btih:${HASH}`,
    category: 'movie',
    metadata: {
      name: 'Paper',
      description: null,
      bio: null,
      releaseDate: null,
      attributes: {},
    },
    provenance: {},
    infoHash: HASH,
    expiresAt: null,
  },
  identity: { status: 'declared', infoHash: HASH },
  infoHashes: { v1: HASH, v2: null },
  searchMetadata: 'merged',
  conflicts: [],
  omitted: [],
  ...more,
});

type Version = Plugin['versions'][number];

export const pluginVersion = (version: string, more: Partial<Version> = {}): Version => ({
  version,
  sdk: '^0.2.0',
  compatible: true,
  source: { type: 'local' },
  manifestSha256: 'b'.repeat(64),
  artifactSha256: 'c'.repeat(64),
  sizeBytes: 12_300,
  installedAt: '2026-01-01T10:00:00.000Z',
  integrity: { published: 'absent', limitations: ['UPLOADED'] },
  publisher: { identity: 'unverified', limitations: ['UPLOADED'] },
  ...more,
});

export const plugin = (id: string, more: Partial<Plugin> = {}): Plugin => ({
  id,
  enabled: true,
  state: 'active',
  activeCalls: 0,
  desiredVersion: '1.0.0',
  previousVersion: null,
  activeVersion: '1.0.0',
  pendingActivation: false,
  versions: [pluginVersion('1.0.0')],
  ...more,
});

export const plugins = (more: Partial<Plugins> = {}): Plugins => ({
  mode: 'managed',
  restartRequired: false,
  plugins: [],
  removed: [],
  ...more,
});

export const preview = ({
  version = '1.0.0',
  ...more
}: Partial<Preview> & { version?: string } = {}): Preview => ({
  source: {
    type: 'npm',
    registry: 'registry.npmjs.org',
    package: '@scope/one',
    version,
    integrity: 'sha512-x',
  },
  archive: { bytes: 2000, unpackedBytes: 8000, entries: 3 },
  installation: 'new',
  plugin: {
    id: 'one',
    version,
    sdk: '^0.2.0',
    categories: ['movie'],
    transports: ['http'],
    httpMethods: ['GET'],
    allowedHosts: ['source.example'],
    maintainers: [{ name: 'Ada Example', contact: null }],
    deprecation: null,
    manifestSha256: 'b'.repeat(64),
    artifactSha256: 'c'.repeat(64),
    sizeBytes: 8000,
  },
  integrity: {
    sha256: 'e'.repeat(64),
    sha512: 'sha512-x',
    published: 'verified',
    expected: 'absent',
    limitations: [],
  },
  publisher: {
    identity: 'unverified',
    limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
  },
  approval: { status: 'required', archiveDigest: `sha256:${'e'.repeat(64)}` },
  ...more,
});

export const problem = (
  code: string,
  message: string,
  more: Partial<ApiErrorBody['error']> = {},
): ApiErrorBody => ({ error: { code, message, requestId: 'request-1', ...more } }) as ApiErrorBody;
