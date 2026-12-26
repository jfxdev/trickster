import type {
  AcquisitionReport,
  InstallationPreview,
  InstallationResult,
} from '../../application/plugins/acquisition/plugin-acquisition.js';
import type {
  ManagedPluginStatus,
  PluginManagementStatus,
  VersionStatus,
} from '../../application/plugins/plugin-manager.js';
import type { PluginProvenance } from '../../domain/managed-plugin.js';
import type {
  LimitationDto,
  PluginDto,
  PluginInstallationDto,
  PluginPreviewDto,
  PluginsResponseDto,
} from './dto.js';

// As in version 1, every field is named here, so nothing new can leave the application by accident.

type VersionDto = PluginDto['versions'][number];
type SourceType = PluginProvenance['type'];

/** What Trickstarr does not check about who has made a package, for each kind of source (ADR 019). */
const PUBLISHER_LIMITATIONS = {
  local: ['UPLOADED'],
  npm: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
  github: ['GITHUB_ATTESTATION_NOT_CHECKED'],
} as const satisfies Readonly<Record<SourceType, readonly LimitationDto[]>>;

const publisherOf = (type: SourceType) => ({
  identity: 'unverified' as const,
  limitations: [...PUBLISHER_LIMITATIONS[type]],
});

/** npm always has to publish a digest, and nobody does for an upload. Of GitHub it was not written down. */
const RECORDED_INTEGRITY = {
  local: { published: 'absent', limitations: ['UPLOADED'] },
  npm: { published: 'verified', limitations: [] },
  github: { published: 'unknown', limitations: ['PUBLISHED_DIGEST_NOT_RECORDED'] },
} as const satisfies Readonly<Record<SourceType, unknown>>;

function sourceOf(source: PluginProvenance): VersionDto['source'] {
  switch (source.type) {
    case 'local':
      return { type: 'local' };
    case 'npm': {
      const { registry, version, integrity } = source;
      return { type: 'npm', registry, package: source.package, version, integrity };
    }
    case 'github': {
      const { repository, tag, asset, assetSha256 } = source;
      return { type: 'github', repository, tag, asset, assetSha256 };
    }
  }
}

function versionOf(version: VersionStatus): VersionDto {
  const { type } = version.source;
  const { published, limitations } = RECORDED_INTEGRITY[type];
  return {
    version: version.version,
    sdk: version.sdk,
    compatible: version.compatible,
    source: sourceOf(version.source),
    manifestSha256: version.manifestSha256,
    artifactSha256: version.artifactSha256,
    sizeBytes: version.manifestBytes + version.artifactBytes,
    installedAt: version.installedAt,
    integrity: { published, limitations: [...limitations] },
    publisher: publisherOf(type),
  };
}

export const toPlugin = (plugin: ManagedPluginStatus): PluginDto => ({
  id: plugin.id,
  state: plugin.state,
  enabled: plugin.enabled,
  desiredVersion: plugin.desiredVersion,
  previousVersion: plugin.previousVersion,
  activeVersion: plugin.active?.version ?? null,
  activeCalls: plugin.activeCalls,
  pendingActivation: plugin.pendingActivation,
  versions: plugin.versions.map(versionOf),
});

export const toPlugins = (
  status: PluginManagementStatus,
  mode: 'managed' | 'declarative' = 'managed',
  reconciliationError?: string,
): PluginsResponseDto => ({
  mode,
  ...(reconciliationError === undefined ? {} : { reconciliationError }),
  restartRequired: status.restartRequired,
  plugins: status.plugins.map(toPlugin),
  removed: status.removed.map(({ id, version, state, activeCalls }) => ({
    id,
    version,
    state,
    activeCalls,
  })),
});

/** The operator lists the plugins in the configuration, and there is no store. */
export const UNMANAGED_PLUGINS: PluginsResponseDto = Object.freeze({
  mode: 'manual',
  restartRequired: false,
  plugins: [],
  removed: [],
});

function integrityLimitations({ source, integrity }: AcquisitionReport): LimitationDto[] {
  if (source.type === 'local') return ['UPLOADED'];
  return integrity.published === 'absent' ? ['NO_PUBLISHED_DIGEST'] : [];
}

function reportOf(report: AcquisitionReport) {
  const { source, archive, integrity, plugin } = report;
  const { id, version, sdk, categories, capabilities, allowedHosts, maintainers, deprecation } =
    plugin.manifest;
  return {
    source: sourceOf(source),
    plugin: {
      id,
      version,
      sdk,
      categories: [...categories],
      transports: [...capabilities.transports],
      httpMethods: [...capabilities.httpMethods],
      allowedHosts: [...allowedHosts],
      maintainers: maintainers.map(({ name, contact = null }) => ({ name, contact })),
      deprecation:
        deprecation === undefined
          ? null
          : {
              since: deprecation.since,
              message: deprecation.message,
              removalDate: deprecation.removalDate ?? null,
              replacementId: deprecation.replacementId ?? null,
            },
      manifestSha256: plugin.manifestSha256,
      artifactSha256: plugin.artifactSha256,
      sizeBytes: plugin.manifestBytes + plugin.artifactBytes,
    },
    archive: {
      bytes: archive.bytes,
      unpackedBytes: archive.unpackedBytes,
      entries: archive.entries,
    },
    integrity: {
      sha256: integrity.sha256,
      sha512: integrity.sha512,
      published: integrity.published,
      expected: integrity.expected,
      limitations: integrityLimitations(report),
    },
    publisher: publisherOf(source.type),
  };
}

export const toPreview = (preview: InstallationPreview): PluginPreviewDto => ({
  ...reportOf(preview),
  installation: preview.installation,
  approval: { status: 'required', archiveDigest: preview.integrity.sha256 },
});

export const toInstallation = (result: InstallationResult): PluginInstallationDto => ({
  ...reportOf(result),
  approval: { status: 'given', archiveDigest: result.integrity.sha256 },
  state: toPlugins(result.status),
});
