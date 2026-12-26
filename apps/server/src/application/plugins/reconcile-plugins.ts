import { isSdkCompatible, SDK_VERSION, type Clock } from '@trickstarr/sdk';
import {
  PluginManagementError,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginDigests,
  type PluginState,
} from '../../domain/managed-plugin.js';
import type { RemoteSelection } from '../../domain/plugin-acquisition.js';
import type { PluginSource } from '../../domain/plugin.js';
import type { Acquired } from './acquisition/create-plugin-acquisition.js';
import type { PluginAddition, PluginStore } from './plugin-store.js';
import type { PluginStoreLimits } from './settings.js';
import { sameContent } from './state.js';

export interface DeclarativePlugin extends PluginDigests {
  readonly id: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly archiveDigest: string;
  readonly source: RemoteSelection | { readonly type: 'local'; readonly path: string };
}

interface Reconciliation {
  readonly desired: readonly DeclarativePlugin[];
  readonly store: PluginStore;
  readonly clock: Clock;
  readonly limits: PluginStoreLimits;
  readonly acquire: (plugin: DeclarativePlugin) => Promise<Acquired>;
  readonly beforeCommit: (source: PluginSource) => Promise<void>;
}

function assertPinned(installed: InstalledVersion, pin: DeclarativePlugin): void {
  if (!sameContent(installed, pin)) {
    throw new PluginManagementError(
      'VERSION_CONFLICT',
      'the declared version has other content in the store',
      pin.id,
    );
  }
  if (!isSdkCompatible(installed.sdk, SDK_VERSION)) {
    throw new PluginManagementError(
      'SDK_INCOMPATIBLE',
      'the declared version requires a different SDK',
      pin.id,
    );
  }
}

async function intact(
  store: PluginStore,
  id: string,
  installed: InstalledVersion,
): Promise<boolean> {
  try {
    await store.verify(id, installed);
    return true;
  } catch (error) {
    if (error instanceof PluginManagementError && error.reason === 'ARTIFACT_INVALID') return false;
    throw error;
  }
}

function previousOf(
  plugin: ManagedPlugin | undefined,
  version: string,
  limits: PluginStoreLimits,
): InstalledVersion | undefined {
  if (plugin === undefined || limits.maxVersionsPerPlugin === 1) return undefined;
  const previous =
    plugin.desiredVersion === version ? plugin.previousVersion : plugin.desiredVersion;
  return plugin.versions.find((entry) => entry.version === previous);
}

/** Plans and commits the entire set in one store transaction. */
export function reconcilePlugins({
  desired,
  store,
  clock,
  limits,
  acquire,
  beforeCommit,
}: Reconciliation): Promise<PluginState> {
  return store.update(async (current, generation) => {
    if (desired.length > limits.maxPlugins) {
      throw new PluginManagementError('QUOTA_EXCEEDED', 'too many plugins are declared');
    }
    const existing = new Map(current.plugins.map((plugin) => [plugin.id, plugin]));
    const plugins: ManagedPlugin[] = [];
    const additions: PluginAddition[] = [];
    let bytes = 0;
    let changed = desired.length !== existing.size;
    for (const pin of desired) {
      const { id, version, enabled } = pin;
      const plugin = existing.get(id);
      const installed = plugin?.versions.find((entry) => entry.version === version);
      if (installed !== undefined) assertPinned(installed, pin);

      let selected: InstalledVersion;
      if (installed !== undefined && (await intact(store, id, installed))) {
        selected = installed;
      } else {
        const { report, files } = await acquire(pin);
        const { manifest, ...content } = report.plugin;
        if (manifest.id !== id || manifest.version !== version) {
          throw new PluginManagementError(
            'MANIFEST_INVALID',
            'the manifest does not declare the pinned ID and version',
            id,
          );
        }
        if (!sameContent(content, pin)) {
          throw new PluginManagementError(
            'DIGEST_MISMATCH',
            'the files do not match the declared digests',
            id,
          );
        }
        selected =
          installed === undefined
            ? {
                ...content,
                version,
                generation,
                sdk: manifest.sdk,
                source: report.source,
                installedAt: new Date(clock.now()).toISOString(),
              }
            : { ...installed, generation };
        additions.push({ id, version: selected, files });
      }

      const previous = previousOf(plugin, version, limits);
      const previousVersion = previous?.version ?? null;
      const versions = previous === undefined ? [selected] : [selected, previous];
      bytes += versions.reduce((sum, entry) => sum + entry.manifestBytes + entry.artifactBytes, 0);
      if (bytes > limits.maxTotalBytes) {
        throw new PluginManagementError('QUOTA_EXCEEDED', 'the plugin store is full', id);
      }
      changed ||=
        plugin?.enabled !== enabled ||
        plugin.desiredVersion !== version ||
        plugin.previousVersion !== previousVersion ||
        plugin.versions.length !== versions.length;
      plugins.push({ id, enabled, desiredVersion: version, previousVersion, versions });
    }
    return changed || additions.length > 0
      ? { state: { plugins }, additions, beforeCommit }
      : undefined;
  });
}
