import { isSdkCompatible, SDK_VERSION, type Clock, type Logger } from '@trickstarr/sdk';
import {
  isPluginProvenance,
  PluginManagementError,
  type ActivePlugin,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginDigests,
  type PluginLifecycleState,
  type PluginState,
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';
import type { ProviderStatus } from '../execution/provider-executor.js';
import type { ContentHasher } from '../ports.js';
import { inspectPackage } from './inspect-package.js';
import type {
  ManagedPluginStatus,
  PluginManagementStatus,
  PluginManager,
  RemovedPluginStatus,
  TrustApproval,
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
  rollBack,
  sameContent,
  selectVersion,
} from './state.js';

/** What the manager may do with running plugins. Nobody else gets it, so nobody else can stop one. */
export interface PluginRuntime {
  /** Every provider this process has loaded. */
  providers(): readonly ProviderStatus[];
  /**
   * Refuses new calls to a provider at once and until the next start, also those that wait for a slot.
   * Lets running ones finish for a bounded time, then ends them. Resolves after the last one.
   */
  drain(providerId: string): Promise<void>;
}

export interface PluginManagerOptions {
  readonly store: PluginStore;
  /** What this process runs. Nobody else can run something from the store, because it has one owner. */
  readonly active: readonly ActivePlugin[];
  readonly runtime: PluginRuntime;
  readonly limits: PluginStoreLimits;
  readonly hasher: ContentHasher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly sdkVersion?: string;
  readonly mode?: PluginStoreMode;
}

function checkApproval(approval: TrustApproval, actual: PluginDigests, id: string): void {
  // Adapters pass on what they were sent, so the type alone is no proof.
  if ((approval as { readonly trusted?: unknown } | undefined)?.trusted !== true) {
    throw new PluginManagementError('NOT_APPROVED', 'the operator has not approved it', id);
  }
  if (approval.expected !== undefined && !sameContent(approval.expected, actual)) {
    throw new PluginManagementError('DIGEST_MISMATCH', 'the files are not the approved ones', id);
  }
}

type Service = Pick<ProviderStatus, 'lifecycle' | 'active'>;

/** `wants` is what is to run after the next start, `runs` what this process has loaded. */
function stateOf(
  wants: ActivePlugin | undefined,
  runs: ActivePlugin | undefined,
  { lifecycle }: Service,
): PluginLifecycleState {
  if (runs === undefined) return wants === undefined ? 'disabled' : 'activation-pending';
  if (wants === undefined) return lifecycle === 'stopped' ? 'stopped' : 'draining';
  if (lifecycle === 'draining') return 'draining';
  if (lifecycle !== 'ready') return 'activation-pending';
  return sameContent(runs, wants) ? 'active' : 'version-pending';
}

export function createPluginManager(options: PluginManagerOptions): PluginManager {
  const {
    store,
    active,
    runtime,
    limits,
    hasher,
    clock,
    logger,
    sdkVersion = SDK_VERSION,
    mode = 'managed',
  } = options;
  const running = new Map(active.map((plugin) => [plugin.id, plugin]));

  /** The installed version whose content this process runs. Its name alone could be reused. */
  const runningVersion = ({ id, versions }: ManagedPlugin): string | undefined => {
    const runs = running.get(id);
    return runs && versions.find((version) => sameContent(version, runs))?.version;
  };

  const serviceOf = (id: string): Service =>
    runtime.providers().find(({ manifest }) => manifest.id === id) ?? {
      lifecycle: 'stopped',
      active: 0,
    };

  const describe = (state: PluginState): PluginManagementStatus => {
    const wanted = new Map(activationOf(state).map((plugin) => [plugin.id, plugin]));
    const plugins = state.plugins.map((plugin): ManagedPluginStatus => {
      const runs = running.get(plugin.id);
      const service = serviceOf(plugin.id);
      const lifecycle = stateOf(wanted.get(plugin.id), runs, service);
      return Object.freeze({
        ...plugin,
        versions: plugin.versions.map((version) => ({
          ...version,
          compatible: isSdkCompatible(version.sdk, sdkVersion),
        })),
        state: lifecycle,
        active: runs ?? null,
        activeCalls: service.active,
        pendingActivation: lifecycle !== 'active' && lifecycle !== 'disabled',
      });
    });
    const removed = [...running.values()]
      .filter(({ id }) => !state.plugins.some((plugin) => plugin.id === id))
      .map((plugin): RemovedPluginStatus => {
        const { lifecycle, active: activeCalls } = serviceOf(plugin.id);
        const stopped = lifecycle === 'stopped';
        return Object.freeze({ ...plugin, state: stopped ? 'stopped' : 'draining', activeCalls });
      });
    return Object.freeze({
      plugins,
      removed,
      restartRequired:
        removed.length > 0 || plugins.some(({ pendingActivation }) => pendingActivation),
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

  /**
   * Takes out of service what runs but is not wanted any more, before anybody can call it again. Every
   * committed state that is seen goes through here, so that a change whose outcome was unknown takes effect
   * as soon as it is known. Doing it twice is harmless.
   */
  const retire = (state: PluginState): void => {
    const wanted = new Set(activationOf(state).map(({ id }) => id));
    for (const { id, version } of active) {
      if (wanted.has(id) || serviceOf(id).lifecycle !== 'ready') continue;
      void runtime.drain(id).then(() => {
        logger.info('plugin stopped', { pluginId: id, version });
      });
    }
  };

  const assertManaged = (): void => {
    if (mode === 'declarative') {
      throw new PluginManagementError(
        'PLUGINS_DECLARATIVE',
        'edit the plugin declaration and restart the server',
      );
    }
  };

  /** Everything that changes the state goes through here. */
  const update = async (
    ...[edit]: Parameters<PluginStore['update']>
  ): ReturnType<PluginStore['update']> => {
    assertManaged();
    try {
      const state = await store.update((current, generation) => {
        // In the order of the changes: if the one before has failed but was stored, no later read may
        // show it any more.
        retire(current);
        return edit(current, generation);
      });
      retire(state);
      return state;
    } catch (error) {
      // The only failure after which the change may have been made nevertheless. If this cannot be read
      // either, the next status or change finds out.
      if (error instanceof PluginManagementError && error.reason === 'STORE_UNAVAILABLE') {
        await store.read().then(retire, () => undefined);
      }
      throw error;
    }
  };

  const change = async (
    id: string,
    action: string,
    edit: (plugin: ManagedPlugin) => ManagedPlugin | undefined | Promise<ManagedPlugin | undefined>,
  ): Promise<PluginManagementStatus> => {
    let changed = false as boolean;
    const state = await update(async (current) => {
      const edited = await edit(findPlugin(current, id));
      changed = edited !== undefined;
      return edited === undefined ? undefined : { state: replacePlugin(current, edited) };
    });
    if (changed) logger.info(action, { pluginId: id });
    return describe(state);
  };

  return Object.freeze<PluginManager>({
    async status() {
      const state = await store.read();
      retire(state);
      return describe(state);
    },

    inspect: (files) => inspectPackage(files, hasher, sdkVersion),

    async install(request) {
      assertManaged();
      const { files, source } = request;
      const { manifest, ...content } = inspectPackage(files, hasher, sdkVersion);
      const { id, version, sdk } = manifest;
      checkApproval(request.approval, content, id);
      if (!isPluginProvenance(source)) {
        throw new PluginManagementError(
          'SOURCE_INVALID',
          'the source is not described validly',
          id,
        );
      }

      let changed = true as boolean;
      const state = await update(async (current, generation) => {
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

    selectVersion: (id, version, approval) =>
      change(id, 'plugin version selected', async (plugin) => {
        const installed = findVersion(plugin, version);
        if (approval !== undefined) checkApproval(approval, installed, id);
        await assertUsable(id, installed);
        return plugin.desiredVersion === version
          ? undefined
          : selectVersion(plugin, version, runningVersion(plugin));
      }),

    rollback: (id, version) =>
      change(id, 'plugin rolled back', async (plugin) => {
        const edited = rollBack(plugin, version);
        await assertUsable(id, findVersion(plugin, version));
        return edited;
      }),

    removeVersion: (id, version) =>
      change(id, 'plugin version removed', (plugin) => {
        findVersion(plugin, version);
        const used = [plugin.desiredVersion, plugin.previousVersion, runningVersion(plugin)];
        if (used.includes(version)) {
          throw new PluginManagementError('VERSION_IN_USE', 'the version is still in use', id);
        }
        return { ...plugin, versions: plugin.versions.filter((v) => v.version !== version) };
      }),

    async remove(id) {
      const state = await update((current) => {
        findPlugin(current, id);
        return { state: { plugins: current.plugins.filter((plugin) => plugin.id !== id) } };
      });
      logger.info('plugin removed', { pluginId: id });
      return describe(state);
    },

    close: () => store.close(),
  });
}
