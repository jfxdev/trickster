import type { Provenance } from '@trickstarr/sdk';
import type {
  ExecutionFailure,
  ProviderIdentity,
  ProviderStatus,
} from '../../application/execution/provider-executor.js';
import type { SourceStatus } from '../../application/network/governor.js';
import type { ResolvedArtifact } from '../../application/resolution/result.js';
import type { SearchRequest } from '../../application/search/plan.js';
import type {
  ReleaseIdentity,
  SearchResponse,
  SourceRelease,
} from '../../application/search/result.js';
import type {
  AlternativeDto,
  IdentityDto,
  ProvidersResponseDto,
  ResolutionDto,
  SearchRequestDto,
  SearchResponseDto,
} from './dto.js';

// Every field is named here, so nothing new can leave the application by accident.

const providerOf = ({ id, version }: ProviderIdentity) => ({ id, version });

type Described = Pick<SourceRelease['release'], 'metadata'>;
const metadataOf = ({ metadata }: Described) => {
  const { name, description, bio, releaseDate, attributes } = metadata;
  return { name, description, bio, releaseDate, attributes: { ...attributes } };
};
const provenanceOf = (provenance: Readonly<Record<string, Provenance>>) => ({ ...provenance });

function identityOf(identity: ReleaseIdentity): IdentityDto {
  switch (identity.status) {
    case 'verified':
      return {
        status: 'verified',
        infoHash: identity.infoHash,
        infoHashes: { v1: identity.infoHashes.v1, v2: identity.infoHashes.v2 },
        basis: identity.basis,
        verifiedAt: new Date(identity.verifiedAt).toISOString(),
      };
    case 'declared':
      return { status: 'declared', infoHash: identity.infoHash };
    case 'unknown':
      return { status: 'unknown' };
  }
}

const failureOf = ({ code, message, retry }: ExecutionFailure) => ({
  code,
  message,
  retryAfterMs: retry?.retryAfterMs ?? null,
});

export function toSearchRequest(dto: SearchRequestDto): SearchRequest {
  const { query, providers, requires, preferences, cursor } = dto;
  return {
    // The application checks it again, with rules that depend on the category.
    query,
    ...(providers === undefined ? {} : { providers }),
    ...(requires === undefined ? {} : { requires }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function toSearchResponse(response: SearchResponse): SearchResponseDto {
  const releaseOf = ({
    guid,
    release,
    provider,
    identity,
    stale,
  }: SourceRelease): AlternativeDto => ({
    guid,
    id: release.id,
    provider: providerOf(provider),
    category: release.category,
    metadata: metadataOf(release),
    infoHash: release.infoHash,
    sizeBytes: release.sizeBytes,
    seeders: release.seeders,
    provenance: provenanceOf(release.provenance),
    identity: identityOf(identity),
    stale,
  });
  return {
    items: response.items.map((item) => ({
      ...releaseOf(item),
      relevance: { score: item.relevance.score, signals: { ...item.relevance.signals } },
      alternatives: item.alternatives.map(releaseOf),
    })),
    nextCursor: response.nextCursor ?? null,
    providers: response.providers.map((report) => ({
      provider: providerOf(report.provider),
      status: report.status,
      error: report.error === undefined ? null : failureOf(report.error),
      releases: report.releases,
      hasMore: report.hasMore,
      truncated: report.truncated ?? null,
    })),
    partial: response.partial,
    stale: response.stale,
  };
}

export function toResolution(resolved: ResolvedArtifact): ResolutionDto {
  const { guid, provider, artifact, identity, infoHashes, searchMetadata, conflicts, omitted } =
    resolved;
  const described = {
    category: artifact.category,
    metadata: metadataOf(artifact),
    infoHash: artifact.infoHash,
    provenance: provenanceOf(artifact.provenance),
    expiresAt: artifact.expiresAt === null ? null : new Date(artifact.expiresAt).toISOString(),
  };
  return {
    guid,
    provider: providerOf(provider),
    artifact:
      artifact.type === 'magnet'
        ? { type: 'magnet', uri: artifact.uri, ...described }
        : {
            type: 'torrent',
            contentBase64: Buffer.from(artifact.bytes).toString('base64'),
            sizeBytes: artifact.bytes.byteLength,
            ...described,
          },
    identity: identityOf(identity),
    infoHashes: { v1: infoHashes.v1, v2: infoHashes.v2 },
    searchMetadata,
    conflicts: conflicts.map(({ field, used, other }) => ({
      field,
      used,
      other: { value: other.value, provenance: other.provenance },
    })),
    omitted: [...omitted],
  };
}

export function toProviders(
  statuses: readonly ProviderStatus[],
  sources: readonly SourceStatus[],
): ProvidersResponseDto {
  const states = new Map(sources.map((source) => [source.providerId, source]));
  return {
    providers: statuses.map(({ manifest, lifecycle }) => {
      const { capabilities, deprecation } = manifest;
      const { pagination } = capabilities;
      const source = states.get(manifest.id);
      return {
        ...providerOf(manifest),
        categories: [...manifest.categories],
        searchFields: [...capabilities.searchFields],
        pagination: {
          mode: pagination.mode,
          maxPageSize: pagination.mode === 'none' ? null : pagination.maxPageSize,
        },
        lifecycle,
        health: source?.health ?? 'healthy',
        retryAfterMs: source?.retryAfterMs ?? null,
        deprecation:
          deprecation === undefined
            ? null
            : {
                since: deprecation.since,
                message: deprecation.message,
                removalDate: deprecation.removalDate ?? null,
                replacementId: deprecation.replacementId ?? null,
              },
      };
    }),
  };
}
