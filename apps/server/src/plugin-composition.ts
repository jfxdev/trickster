import type { Clock, Logger } from '@trickster/sdk';
import { createDeclarativeAcquisition } from './acquisition-composition.js';
import {
  createPluginManager,
  type PluginRuntime,
} from './application/plugins/create-plugin-manager.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import { reconcilePlugins } from './application/plugins/reconcile-plugins.js';
import { activationOf } from './application/plugins/state.js';
import type { ProviderSettings } from './application/provider-registry.js';
import {
  PluginManagementError,
  type PluginManagementReason,
  type PluginState,
} from './domain/managed-plugin.js';
import { PluginAcquisitionError } from './domain/plugin-acquisition.js';
import type { PluginSource } from './domain/plugin.js';
import type { Settings } from './infrastructure/config.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { openFilesystemPluginStore } from './infrastructure/plugin-store/filesystem-plugin-store.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

export interface PluginStartup<Registration> {
  readonly source: PluginSource;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
  /** A changed declaration is loaded before its store transaction can commit. */
  readonly registration?: Registration;
  /** A failed declaration can leave the prior committed set in service. */
  readonly reconciliationError?: string;
  manage(runtime: PluginRuntime): PluginManager | undefined;
  close(): Promise<void>;
}

export interface PluginStartupOptions<Registration> {
  readonly settings: Settings;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly network?: NetworkOverrides | undefined;
  readonly register: (
    source: PluginSource,
    settings: Readonly<Record<string, ProviderSettings>>,
  ) => Promise<Registration>;
}

function enabledSettings(source: PluginSource, settings: Settings): Settings['providers'] {
  return Object.fromEntries(
    source.allow.map(({ id }) => [id, { ...settings.providers[id], enabled: true }]),
  );
}

const REFUSE_RECOVERY: ReadonlySet<PluginManagementReason> = new Set([
  'LOCK_LOST',
  'LOCKFILE_INVALID',
  'LOCKFILE_MISSING',
  'LOCKFILE_UNSUPPORTED',
  'STORE_BUSY',
  'STORE_UNSUPPORTED',
]);

/** Takes ownership of persistent state until the application closes. */
export async function preparePlugins<Registration>(
  options: PluginStartupOptions<Registration>,
): Promise<PluginStartup<Registration>> {
  const { settings, clock, logger } = options;
  const { mode, dataDirectory: directory, limits } = settings.pluginStore;
  if (mode === 'manual') {
    return {
      source: settings.plugins,
      providers: settings.providers,
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  const store = await openFilesystemPluginStore({ directory, logger, mode });
  try {
    const committed = await store.read();
    // A read-only filesystem can still start with the committed state.
    await store.recover().catch((error: unknown) => {
      if (!(error instanceof PluginManagementError)) throw error;
      logger.warn('the plugin store could not be cleaned up', { reason: error.reason });
    });

    let state: PluginState = committed;
    let registration: Registration | undefined;
    let reconciliationError: string | undefined;
    const declaration = settings.declaration;
    if (declaration !== undefined) {
      const acquisition = createDeclarativeAcquisition(options, declaration.bundleDirectory);
      const activation = { started: false };
      try {
        state = await reconcilePlugins({
          desired: declaration.desired,
          store,
          clock,
          limits,
          acquire: (pin) => acquisition.acquire(pin),
          beforeCommit: async (source) => {
            activation.started = true;
            registration = await options.register(source, enabledSettings(source, settings));
          },
        });
      } catch (error) {
        // Once registration begins, module code could have run. A new process must do recovery.
        if (
          activation.started ||
          committed.plugins.length === 0 ||
          !(error instanceof PluginManagementError || error instanceof PluginAcquisitionError) ||
          (error instanceof PluginManagementError && REFUSE_RECOVERY.has(error.reason))
        ) {
          throw error;
        }
        reconciliationError = error.reason;
        logger.warn('plugin declaration failed, starting with the committed plugin set', {
          reason: reconciliationError,
          ...(error instanceof PluginManagementError && error.pluginId !== undefined
            ? { pluginId: error.pluginId }
            : {}),
        });
      } finally {
        await acquisition.close();
      }
    }

    const source = store.activate(state);
    const active = activationOf(state);
    for (const id of Object.keys(settings.providers)) {
      if (!state.plugins.some((plugin) => plugin.id === id)) {
        logger.warn('configuration of a plugin that is not installed is ignored', {
          providerId: id,
        });
      }
    }
    return {
      source,
      providers: enabledSettings(source, settings),
      ...(registration === undefined ? {} : { registration }),
      ...(reconciliationError === undefined ? {} : { reconciliationError }),
      close: () => store.close(),
      manage: (runtime) =>
        createPluginManager({
          store,
          active,
          runtime,
          limits,
          hasher: contentHasher,
          clock,
          logger,
          mode,
        }),
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}
