import { isSdkCompatible, SDK_VERSION, type Clock, type Logger } from '@trickster/sdk';
import {
  isPluginProvenance,
  PluginManagementError,
  type ActivePlugin,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginDigests,
  type PluginState,
} from '../../domain/managed-plugin.js';
import type { ContentHasher } from '../ports.js';
import { inspectPackage } from './inspect-package.js';
import type {
  InstallRequest,
  ManagedPluginStatus,
  PluginManagementStatus,
  PluginManager,
} from './plugin-manager.js';
import type { PluginStore } from './plugin-store.js';
import type { PluginStoreLimits } from './settings.js';
import {
  activationOf,
  addVersion,
  findPlugin,
  findVersion,
  replacePlugin,
  replaceVersion,
  sameContent,
  selectVersion,
} from './state.js';

export interface PluginManagerOptions {
  readonly store: PluginStore;
  /**
   * What is running. `undefined` in a process that does not know, because a server of its own may be
   * using the store. An empty list says that nothing runs, so be sure of it.
   */
  readonly active: readonly ActivePlugin[] | undefined;
  readonly limits: PluginStoreLimits;
  readonly hasher: ContentHasher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly sdkVersion?: string;
}

function checkApproval({ approval }: InstallRequest, actual: PluginDigests, id: string): void {
  // Adapters pass on what they were sent, so the type alone is no proof.
  if ((approval as { readonly trusted?: unknown } | undefined)?.trusted !== true) {
    throw new PluginManagementError('NOT_APPROVED', 'the operator has not approved it', id);
  }
  if (approval.expected !== undefined && !sameContent(approval.expected, actual)) {
    throw new PluginManagementError('DIGEST_MISMATCH', 'the files are not the approved ones', id);
  }
}

export function createPluginManager(options: PluginManagerOptions): PluginManager {
  const { store, active, limits, hasher, clock, logger, sdkVersion = SDK_VERSION } = options;
  const running = new Map(active?.map((plugin) => [plugin.id, plugin]));

  /** The installed version whose content this process runs. Its name alone could be reused. */
  const runningVersion = ({ id, versions }: ManagedPlugin): string | undefined => {
    const runs = running.get(id);
    return runs && versions.find((version) => sameContent(version, runs))?.version;
  };

  const describe = (state: PluginState): PluginManagementStatus => {
    const wanted = new Map(activationOf(state).map((plugin) => [plugin.id, plugin]));
    const plugins = state.plugins.map((plugin): ManagedPluginStatus => {
      const runs = running.get(plugin.id);
      const wants = wanted.get(plugin.id);
      const settled =
        runs === undefined || wants === undefined ? runs === wants : sameContent(runs, wants);
      return Object.freeze({
        ...plugin,
        versions: plugin.versions.map((version) => ({
          ...version,
          compatible: isSdkCompatible(version.sdk, sdkVersion),
        })),
        active: active === undefined ? undefined : (runs ?? null),
        pendingActivation: active === undefined ? undefined : !settled,
      });
    });
    const removed = [...running.values()].filter(
      ({ id }) => !state.plugins.some((plugin) => plugin.id === id),
    );
    return Object.freeze({
      plugins,
      removed,
      restartRequired:
        active === undefined
          ? undefined
          : removed.length > 0 || plugins.some(({ pendingActivation }) => pendingActivation),
    });
  };

  /** A version may only become the one to run if its files are intact and it fits this server. */
  const assertUsable = async (id: string, version: InstalledVersion): Promise<void> => {
    if (!isSdkCompatible(version.sdk, sdkVersion)) {
      throw new PluginManagementError(
        'SDK_INCOMPATIBLE',
        `requires SDK "${version.sdk}", this server provides ${sdkVersion}`,
        id,
      );
    }
    await store.verify(id, version);
  };

  const change = async (
    id: string,
    action: string,
    edit: (plugin: ManagedPlugin) => ManagedPlugin | undefined | Promise<ManagedPlugin | undefined>,
  ): Promise<PluginManagementStatus> => {
    let changed = false as boolean;
    const state = await store.update(async (current) => {
      const edited = await edit(findPlugin(current, id));
      changed = edited !== undefined;
      return edited === undefined ? undefined : { state: replacePlugin(current, edited) };
    });
    if (changed) logger.info(action, { pluginId: id });
    return describe(state);
  };

  return Object.freeze<PluginManager>({
    status: async () => describe(await store.read()),
    inspect: (files) => inspectPackage(files, hasher, sdkVersion),

    async install(request) {
      const { files, source } = request;
      const { manifest, ...content } = inspectPackage(files, hasher, sdkVersion);
      const { id, version, sdk } = manifest;
      checkApproval(request, content, id);
      if (!isPluginProvenance(source)) {
        throw new PluginManagementError(
          'SOURCE_INVALID',
          'the source is not described validly',
          id,
        );
      }

      let changed = true as boolean;
      const state = await store.update(async (current, generation) => {
        const installed = current.plugins
          .find((plugin) => plugin.id === id)
          ?.versions.find((entry) => entry.version === version);
        if (installed === undefined) {
          const installedAt = new Date(clock.now()).toISOString();
          const added = { version, generation, sdk, ...content, source, installedAt };
          return {
            state: addVersion(current, id, added, limits),
            add: { id, version: added, files },
          };
        }
        if (!sameContent(installed, content)) {
          throw new PluginManagementError(
            'VERSION_CONFLICT',
            'the version is installed with other content',
            id,
          );
        }
        const intact = await store.verify(id, installed).then(
          () => true,
          () => false,
        );
        changed = !intact;
        if (intact) return undefined;
        const repaired = { ...installed, generation };
        return {
          state: replaceVersion(current, id, repaired),
          add: { id, version: repaired, files },
        };
      });
      if (changed) {
        const { artifactSha256 } = content;
        logger.info('plugin installed', { pluginId: id, version, artifactSha256 });
      }
      return describe(state);
    },

    enable: (id) =>
      change(id, 'plugin enabled', async (plugin) => {
        await assertUsable(id, findVersion(plugin, plugin.desiredVersion));
        return plugin.enabled ? undefined : { ...plugin, enabled: true };
      }),

    disable: (id) =>
      change(id, 'plugin disabled', (plugin) =>
        plugin.enabled ? { ...plugin, enabled: false } : undefined,
      ),

    selectVersion: (id, version) =>
      change(id, 'plugin version selected', async (plugin) => {
        await assertUsable(id, findVersion(plugin, version));
        return plugin.desiredVersion === version
          ? undefined
          : selectVersion(plugin, version, runningVersion(plugin));
      }),

    removeVersion: (id, version) =>
      change(id, 'plugin version removed', (plugin) => {
        findVersion(plugin, version);
        const used = [plugin.desiredVersion, plugin.previousVersion, runningVersion(plugin)];
        if (used.includes(version)) {
          throw new PluginManagementError('VERSION_IN_USE', 'the version is still in use', id);
        }
        // It might be the only one that is known to work.
        if (active === undefined) {
          throw new PluginManagementError(
            'VERSION_IN_USE',
            'a server may be running the version, which this process cannot tell',
            id,
          );
        }
        return { ...plugin, versions: plugin.versions.filter((v) => v.version !== version) };
      }),

    async remove(id) {
      const state = await store.update((current) => {
        findPlugin(current, id);
        return { state: { plugins: current.plugins.filter((plugin) => plugin.id !== id) } };
      });
      logger.info('plugin removed', { pluginId: id });
      return describe(state);
    },

    close: () => store.close(),
  });
}
