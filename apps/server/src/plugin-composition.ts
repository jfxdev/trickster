import type { Clock, Logger } from '@trickstarr/sdk';
import { createDeclarativeAcquisition } from './acquisition-composition.js';
import {
  createPluginManager,
  type PluginRuntime,
} from './application/plugins/create-plugin-manager.js';
import type { PluginMaintenance, PluginPreflight } from './application/plugins/maintenance.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import { reconcilePlugins } from './application/plugins/reconcile-plugins.js';
import { activationOf, findVersion, NO_PLUGINS, sameContent } from './application/plugins/state.js';
import { preflightProviders, type ProviderSettings } from './application/provider-registry.js';
import { AppError } from './domain/errors.js';
import {
  PluginManagementError,
  type PluginManagementReason,
  type PluginState,
} from './domain/managed-plugin.js';
import { PluginAcquisitionError } from './domain/plugin-acquisition.js';
import type { PluginSource } from './domain/plugin.js';
import { CONFIG_SCHEMA_VERSION, type Settings } from './infrastructure/config.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { BACKUP_SCHEMA_VERSION } from './infrastructure/plugin-store/backup.js';
import { LEGACY_LOCKFILE_VERSION } from './infrastructure/plugin-store/lockfile.js';
import { describePlugins } from './infrastructure/plugins/discover-plugin-files.js';
import { openFilesystemPluginStore } from './infrastructure/plugin-store/filesystem-plugin-store.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

const NO_SOURCE = { directory: undefined, allow: [] };

export interface PluginStartup<Registration> {
  readonly maintenance: PluginMaintenance;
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

function assertDeclaration(settings: Settings, state: PluginState): void {
  const declaration = settings.declaration;
  if (declaration === undefined) return;
  const pins = new Map(declaration.desired.map((pin) => [pin.id, pin]));
  const matches = state.plugins.every((plugin) => {
    const pin = pins.get(plugin.id);
    return (
      pin !== undefined &&
      pin.enabled === plugin.enabled &&
      pin.version === plugin.desiredVersion &&
      sameContent(pin, findVersion(plugin, plugin.desiredVersion))
    );
  });
  if (pins.size !== state.plugins.length || !matches) {
    throw new PluginManagementError(
      'PREFLIGHT_FAILED',
      'the plugin state differs from the mounted declaration',
    );
  }
}

function preflightFor(settings: Settings): PluginPreflight {
  return async (source, state) => {
    assertDeclaration(settings, state);
    try {
      preflightProviders(await describePlugins(source), {
        settings:
          settings.pluginStore.mode === 'manual'
            ? settings.providers
            : enabledSettings(source, settings),
        validator: ajvConfigValidator,
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new PluginManagementError('PREFLIGHT_FAILED', error.issues.join('. '));
    }
  };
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
  const { safeMode } = settings;
  const preflight = preflightFor(settings);
  const maintenance = {
    mode,
    safeMode,
    configVersion: CONFIG_SCHEMA_VERSION,
    backupVersion: BACKUP_SCHEMA_VERSION,
    backup: undefined,
    restore: undefined,
    migrate: undefined,
  };
  if (mode === 'manual') {
    return {
      maintenance: {
        ...maintenance,
        preflight: async () => {
          await preflight(settings.plugins, NO_PLUGINS);
          return { lockfileVersion: LEGACY_LOCKFILE_VERSION, migrationAvailable: false };
        },
      },
      source: safeMode ? NO_SOURCE : settings.plugins,
      providers: safeMode ? {} : settings.providers,
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  let store: Awaited<ReturnType<typeof openFilesystemPluginStore>>;
  try {
    store = await openFilesystemPluginStore({ directory, logger, mode });
  } catch (error) {
    if (!safeMode || !(error instanceof PluginManagementError)) throw error;
    logger.warn('cannot open the plugin store in safe mode', { reason: error.reason });
    return {
      maintenance: { ...maintenance, preflight: () => Promise.reject(error) },
      source: NO_SOURCE,
      providers: {},
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  const operations: PluginMaintenance = {
    ...maintenance,
    preflight: () => store.preflight(preflight),
    ...(safeMode
      ? {
          backup: () => store.backup(),
          restore: (input, signal) => store.restore(input, limits, preflight, signal),
          migrate: () => store.migrate(preflight),
        }
      : {}),
  };
  const manager = (active: ReturnType<typeof activationOf>) => (runtime: PluginRuntime) =>
    createPluginManager({
      store,
      active,
      runtime,
      limits,
      hasher: contentHasher,
      clock,
      logger,
      mode,
    });
  if (safeMode) {
    return {
      maintenance: operations,
      source: NO_SOURCE,
      providers: {},
      close: () => store.close(),
      manage: manager([]),
    };
  }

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
      maintenance: operations,
      source,
      providers: enabledSettings(source, settings),
      ...(registration === undefined ? {} : { registration }),
      ...(reconciliationError === undefined ? {} : { reconciliationError }),
      close: () => store.close(),
      manage: manager(active),
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}
