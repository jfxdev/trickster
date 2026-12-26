import type { Clock } from '@trickstarr/sdk';
import type { FastifyPluginCallback } from 'fastify';
import type { DestinationStream } from 'pino';
import type { buildApp } from './api/app.js';
import { createAcquisition } from './acquisition-composition.js';
import { createApi } from './api-composition.js';
import { createProviderCaches } from './application/cache/provider-caches.js';
import { PROVIDER_CACHE_SHARE } from './application/cache/settings.js';
import {
  createCounters,
  type Counters,
  type Instrumentation,
} from './application/instrumentation.js';
import { DRAIN_GRACE_MS } from './application/execution/provider-executor.js';
import { createRefusalLog, noticeRefusals } from './application/execution/refusals.js';
import type { SourceStatus } from './application/network/governor.js';
import type { ProviderLoader, ScraperFactory } from './application/ports.js';
import type { PluginAcquisition } from './application/plugins/acquisition/plugin-acquisition.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import { createMetricsRecorder } from './application/metrics/recorder.js';
import { createServiceMetrics } from './application/metrics/service-metrics.js';
import { createProviderCalls, type ProviderCalls } from './application/provider-calls.js';
import {
  createDiagnosticHistory,
  createProviderDiagnostics,
} from './application/provider-diagnostics.js';
import type { ContextDependencies } from './application/provider-context.js';
import type { ProviderHealthService } from './application/provider-health.js';
import { registerProviders, type ProviderRegistry } from './application/provider-registry.js';
import type { ArtifactResolutionService } from './application/resolution/resolution-service.js';
import type { SearchService } from './application/search/search-service.js';
import { createMemoryStore } from './infrastructure/cache/memory-store.js';
import { AppError } from './domain/errors.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { loadSettings, type Settings } from './infrastructure/config.js';
import { createCorrelation, type Correlation } from './infrastructure/correlation.js';
import { createInProcessExecutor } from './infrastructure/execution/in-process-executor.js';
import { createRootLogger, createScopedLogger } from './infrastructure/logger.js';
import { directoryProviderLoader } from './infrastructure/plugins/directory-provider-loader.js';
import { processStats } from './infrastructure/process-stats.js';
import { loadSecrets } from './infrastructure/secrets.js';
import {
  createNetworkRuntime,
  type NetworkOverrides,
} from './infrastructure/scraper/network-runtime.js';
import { systemClock } from './infrastructure/system-clock.js';
import { loadUiAssets, UI_DIRECTORY } from './infrastructure/ui-assets.js';
import { SERVER_VERSION } from './infrastructure/version.js';
import { preparePlugins, type PluginStartup } from './plugin-composition.js';
import { createSearchRuntime } from './search-composition.js';

export interface ApplicationOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Replaces plugins of any kind. The official build ships no provider of its own. */
  readonly loader?: ProviderLoader;
  /** Replaces the shared scraper. */
  readonly scrapers?: ScraperFactory;
  /** Test substitutes for the shared scraper's network. */
  readonly network?: NetworkOverrides;
  readonly clock?: Clock;
  /** Where the compiled web UI is, if not where the build puts it. */
  readonly uiDirectory?: string;
  readonly logDestination?: DestinationStream;
  /** More routes under `/api`, behind the API key. */
  readonly routes?: FastifyPluginCallback;
  /** Routes under `/admin`, behind the operator password. */
  readonly adminRoutes?: FastifyPluginCallback;
}

export interface Application {
  readonly app: ReturnType<typeof buildApp>;
  readonly settings: Settings;
  /** Describes the providers. Their code cannot be reached through it. */
  readonly registry: ProviderRegistry;
  /** The way to call a provider, for every operation: see ADR 013. */
  readonly calls: ProviderCalls;
  readonly search: SearchService;
  /** Turns the ID of a release that a search returned into a checked artifact. */
  readonly resolution: ArtifactResolutionService;
  readonly health: ProviderHealthService;
  /**
   * Manages installed plugins. Absent in manual mode. Read-only in declarative mode. It does not check who is
   * calling, so whatever exposes it has to demand the operator's password (#12).
   */
  readonly plugins: PluginManager | undefined;
  /**
   * Gets plugins from npm, GitHub or an upload, for `plugins` to store. Absent when that is, and as
   * unprotected.
   */
  readonly acquisition: PluginAcquisition | undefined;
  /** Counts of what search and caches did, for diagnostics. `/metrics` publishes more. */
  readonly counters: Pick<Counters, 'snapshot'>;
  /** Operational state of every source. Not the same as liveness or readiness. */
  sources(): readonly SourceStatus[];
  /** Listens and returns the address. */
  start(): Promise<string>;
  /** Marks the service not ready, then drains and closes it. */
  stop(): Promise<void>;
}

/** What has to be there before anything can be put together. */
interface Foundation {
  readonly secrets: ReturnType<typeof loadSecrets>;
  readonly configured: Settings;
  readonly clock: Clock;
  readonly root: ReturnType<typeof createRootLogger>;
  readonly correlation: Correlation;
  readonly startup: PluginStartup<Awaited<ReturnType<typeof registerProviders>>>;
}

export async function createApplication(options: ApplicationOptions): Promise<Application> {
  const { env, clock = systemClock } = options;
  const secrets = loadSecrets(env);
  const configured = loadSettings(env);
  const root = createRootLogger(configured.logging.level, options.logDestination);

  if (
    !configured.safeMode &&
    options.loader !== undefined &&
    configured.pluginStore.mode !== 'manual'
  ) {
    throw new AppError('CONFIG_INVALID', 'The plugin store cannot be combined with a loader');
  }
  const correlation = createCorrelation();
  const logger = createScopedLogger(root, undefined, correlation.current);
  const startup = await preparePlugins({
    settings: configured,
    clock,
    logger,
    network: options.network,
    register: (source, settings) =>
      registerProviders({
        loader: directoryProviderLoader(source),
        settings,
        validator: ajvConfigValidator,
        logger,
      }),
  });
  try {
    const foundation = { secrets, configured, clock, root, correlation, startup };
    return await assemble(options, foundation);
  } catch (error) {
    // Nobody gets an application to stop, and the next attempt needs the store.
    await startup.close();
    throw error;
  }
}

async function assemble(
  options: ApplicationOptions,
  { secrets, configured, clock, root, correlation, startup }: Foundation,
): Promise<Application> {
  const { env } = options;
  const scopedLogger = (providerId?: string) =>
    createScopedLogger(root, providerId, correlation.current);
  const metrics = createMetricsRecorder();
  const registration =
    startup.registration ??
    (await registerProviders({
      loader:
        (configured.safeMode ? undefined : options.loader) ??
        directoryProviderLoader(startup.source),
      settings: startup.providers,
      validator: ajvConfigValidator,
      logger: scopedLogger(),
    }));
  const settings: Settings = { ...configured, providers: startup.providers };
  const { registry } = registration;
  const network =
    options.scrapers === undefined
      ? createNetworkRuntime({
          ...options.network,
          limits: settings.scraper,
          clock,
          logger: scopedLogger(),
          env,
          record: metrics.record,
        })
      : undefined;
  const providerStore = createMemoryStore({
    clock,
    maxBytes: Math.floor(settings.cache.maxBytes * PROVIDER_CACHE_SHARE),
    maxEntries: settings.cache.maxEntries,
  });
  const refusals = createRefusalLog();
  const contexts: ContextDependencies = {
    clock,
    logger: scopedLogger,
    scrapers: noticeRefusals(
      options.scrapers ?? (network as NonNullable<typeof network>).scrapers,
      refusals,
    ),
    caches: createProviderCaches(providerStore, scopedLogger),
  };
  const executor = createInProcessExecutor({ registration, contexts });
  const counters = createCounters();
  const instrumentation: Instrumentation = {
    record: (event) => {
      counters.record(event);
      metrics.record(event);
    },
  };
  const history = createDiagnosticHistory(clock);
  const calls = createProviderCalls({
    executor,
    clock,
    instrumentation: {
      record: (event) => {
        instrumentation.record(event);
        history.record(event);
      },
    },
    record: metrics.record,
    refusals,
    limits: settings.search,
  });
  const plugins = startup.manage({
    providers: () => executor.providers(),
    drain: (id) => executor.drain(id, DRAIN_GRACE_MS),
  });
  const acquisition =
    plugins === undefined || settings.pluginStore.mode !== 'managed'
      ? undefined
      : createAcquisition({
          manager: plugins,
          network: options.network,
          clock,
          logger: scopedLogger(),
        });

  const pins = new Map(startup.source.allow.map((pin) => [pin.id, pin]));
  const searching = createSearchRuntime({
    calls,
    pins,
    instrumentation,
    registry,
    settings,
    secrets,
    clock,
    logger: scopedLogger(),
  });
  const sources = (): readonly SourceStatus[] =>
    registry.list().map((entry) => {
      const { id: providerId } = entry.manifest;
      const idle = {
        providerId,
        breaker: 'closed',
        retryAfterMs: null,
        active: 0,
        queued: 0,
      } as const;
      if (!entry.enabled) return { ...idle, health: 'disabled' };
      return network?.status(providerId) ?? { ...idle, health: 'healthy' };
    });

  const assets = loadUiAssets(options.uiDirectory ?? UI_DIRECTORY);
  if (assets === undefined) root.warn('the web UI is not built, so it is not served');

  let ready = true;
  let app: ReturnType<typeof buildApp>;
  try {
    app = createApi({
      services: {
        search: searching.search,
        resolution: searching.resolution,
        providers: () => calls.providers(),
        sources,
      },
      settings,
      secrets,
      clock,
      logger: root,
      isReady: () => ready,
      metrics: createServiceMetrics({
        recorder: metrics,
        version: SERVER_VERSION,
        isReady: () => ready,
        providers: () => calls.providers(),
        sources,
        queues: () => ({
          providers: calls.load(),
          ...(network === undefined ? {} : { sources: network.load() }),
        }),
        caches: () => ({ ...searching.usage(), providers: providerStore.stats() }),
        process: processStats,
      }),
      record: metrics.record,
      correlate: correlation.run,
      admin: {
        maintenance: startup.maintenance,
        diagnostics: createProviderDiagnostics({ calls, counters, history, network }),
        managed:
          plugins === undefined || acquisition === undefined ? undefined : { plugins, acquisition },
        ...(settings.pluginStore.mode === 'declarative' && plugins !== undefined
          ? {
              declarative: {
                plugins,
                ...(startup.reconciliationError === undefined
                  ? {}
                  : { error: startup.reconciliationError }),
              },
            }
          : {}),
      },
      ui:
        assets === undefined
          ? undefined
          : {
              assets,
              version: SERVER_VERSION,
            },
      ...(options.routes === undefined ? {} : { routes: options.routes }),
      ...(options.adminRoutes === undefined ? {} : { adminRoutes: options.adminRoutes }),
    });
    await app.ready();
  } catch (error) {
    // Nobody gets an application to stop, so what has been started must end here.
    searching.refuse();
    calls.close();
    searching.dispose();
    throw error;
  }

  return Object.freeze({
    app,
    settings,
    registry,
    calls,
    search: searching.search,
    resolution: searching.resolution,
    health: searching.health,
    plugins,
    acquisition,
    counters,
    sources,
    start: () => app.listen({ host: settings.server.host, port: settings.server.port }),
    stop: async () => {
      ready = false;
      searching.refuse();
      calls.close();
      // Both drain at once, so that a long request cannot use up the whole shutdown limit.
      // Providers go first, because the calls they finish may still need the network, which gets
      // what is left of the same grace period.
      const started = performance.now();
      const drained = executor
        .close(DRAIN_GRACE_MS)
        .then(() => network?.close(Math.max(0, DRAIN_GRACE_MS - (performance.now() - started))));
      // All finish even if one fails, so nothing is still running when this settles.
      const results = await Promise.allSettled([app.close(), drained, acquisition?.close()]);
      searching.dispose();
      // Last, because an acquisition that is complete still has to reach the store, and because then
      // the next server may own it and remove what this one has run.
      results.push(...(await Promise.allSettled([plugins?.close()])));
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  });
}
