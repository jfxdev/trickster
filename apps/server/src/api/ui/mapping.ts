import type {
  ManagedPluginStatus,
  PluginManagementStatus,
} from '../../application/plugins/plugin-manager.js';
import type { PluginProvenance } from '../../domain/managed-plugin.js';
import type { PluginsResponseDto, SessionStateDto } from './dto.js';
import type { Session } from './sessions.js';

// As in version 1, every field is named here, so nothing new can leave the application by accident.

type PluginDto = PluginsResponseDto['plugins'][number];
type SourceDto = PluginDto['versions'][number]['source'];

export const toSessionState = (session: Session | undefined): SessionStateDto =>
  session === undefined
    ? { authenticated: false, csrfToken: null, expiresAt: null }
    : {
        authenticated: true,
        csrfToken: session.csrfToken,
        expiresAt: new Date(session.expiresAt).toISOString(),
      };

function sourceOf(source: PluginProvenance): SourceDto {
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

const pluginOf = (plugin: ManagedPluginStatus): PluginDto => ({
  id: plugin.id,
  enabled: plugin.enabled,
  desiredVersion: plugin.desiredVersion,
  previousVersion: plugin.previousVersion,
  activeVersion: plugin.active?.version ?? null,
  pendingActivation: plugin.pendingActivation ?? null,
  versions: plugin.versions.map((version) => ({
    version: version.version,
    sdk: version.sdk,
    compatible: version.compatible,
    source: sourceOf(version.source),
    manifestSha256: version.manifestSha256,
    artifactSha256: version.artifactSha256,
    sizeBytes: version.manifestBytes + version.artifactBytes,
    installedAt: version.installedAt,
  })),
});

/** `undefined`: the operator lists the plugins in the configuration, and there is no store. */
export const toPlugins = (status: PluginManagementStatus | undefined): PluginsResponseDto =>
  status === undefined
    ? { mode: 'manual', restartRequired: false, plugins: [], removed: [] }
    : {
        mode: 'managed',
        restartRequired: status.restartRequired ?? null,
        plugins: status.plugins.map(pluginOf),
        removed: status.removed.map(({ id, version }) => ({ id, version })),
      };
