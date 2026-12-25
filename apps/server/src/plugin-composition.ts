import type { Clock, Logger } from '@trickster/sdk';
import { createPluginManager } from './application/plugins/create-plugin-manager.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import { activationOf } from './application/plugins/state.js';
import type { ProviderCalls } from './application/provider-calls.js';
import type { ProviderSettings } from './application/provider-registry.js';
import { PluginManagementError } from './domain/managed-plugin.js';
import type { PluginSource } from './domain/plugin.js';
import type { Settings } from './infrastructure/config.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { openFilesystemPluginStore } from './infrastructure/plugin-store/filesystem-plugin-store.js';

export interface PluginStartup {
  /** What the loader has to verify and load. */
  readonly source: PluginSource;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
  /**
   * Manages the store for a process that has loaded exactly `source`. Call it only after that has
   * succeeded, with the calls to what was loaded. Yields nothing in manual mode, in which the operator
   * edits the configuration.
   */
  manage(calls: ProviderCalls): PluginManager | undefined;
  /** Gives up the store. For a process that does not get as far as `manage`. */
  close(): Promise<void>;
}

export interface PluginStartupOptions {
  readonly settings: Settings;
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * Decides which plugins this process is to run. Runs none of them. In managed mode it takes ownership of the store,
 * which ends with `close`, there or in the manager.
 */
export async function preparePlugins(options: PluginStartupOptions): Promise<PluginStartup> {
  const { settings, clock, logger } = options;
  if (settings.pluginStore.mode === 'manual') {
    return {
      source: settings.plugins,
      providers: settings.providers,
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  const { dataDirectory: directory, limits } = settings.pluginStore;
  const store = await openFilesystemPluginStore({ directory, logger });
  try {
    // First, because an unusable lockfile has to stop the server.
    const state = await store.read();
    // Leftovers do no harm, and every change removes them too. So a read-only file system is no
    // reason not to start.
    await store.recover().catch((error: unknown) => {
      if (!(error instanceof PluginManagementError)) throw error;
      logger.warn('the plugin store could not be cleaned up', { reason: error.message });
    });

    const active = activationOf(state);
    for (const id of Object.keys(settings.providers)) {
      if (!state.plugins.some((plugin) => plugin.id === id)) {
        // Not an error: a plugin can be removed before its configuration is.
        logger.warn('configuration of a plugin that is not installed is ignored', {
          providerId: id,
        });
      }
    }
    return {
      source: store.activate(state),
      // Disabled plugins are not handed to the loader at all, so a broken one can be disabled.
      providers: Object.fromEntries(
        active.map(({ id }) => [id, { ...settings.providers[id], enabled: true }]),
      ),
      close: () => store.close(),
      manage: (calls) =>
        createPluginManager({
          store,
          active,
          calls,
          limits,
          hasher: contentHasher,
          clock,
          logger,
        }),
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}
