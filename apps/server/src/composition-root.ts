import type { Clock } from '@trickster/sdk';
import type { FastifyPluginCallback } from 'fastify';
import type { DestinationStream } from 'pino';
import { buildApp } from './api/app.js';
import { createFailureThrottle } from './api/failure-throttle.js';
import type { ProviderExecutor } from './application/execution/provider-executor.js';
import type { SourceStatus } from './application/network/governor.js';
import type { ProviderLoader, ScraperFactory } from './application/ports.js';
import {
  createContextFactory,
  type ContextDependencies,
  type ContextFactory,
} from './application/provider-context.js';
import { createProviderRegistry, type ProviderRegistry } from './application/provider-registry.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { loadSettings, type Settings } from './infrastructure/config.js';
import { createInProcessExecutor } from './infrastructure/execution/in-process-executor.js';
import { createRootLogger, createScopedLogger } from './infrastructure/logger.js';
import { directoryProviderLoader } from './infrastructure/plugins/directory-provider-loader.js';
import { loadSecrets } from './infrastructure/secrets.js';
import {
  createNetworkRuntime,
  type NetworkOverrides,
} from './infrastructure/scraper/network-runtime.js';
import { systemClock } from './infrastructure/system-clock.js';

// Leaves room for the browser to close within the process's shutdown limit.
const DRAIN_GRACE_MS = 5000;

export interface ApplicationOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Replaces the plugin directory. The official build ships no provider of its own. */
  readonly loader?: ProviderLoader;
  /** Replaces the shared scraper. */
  readonly scrapers?: ScraperFactory;
  /** Test substitutes for the shared scraper's network. */
  readonly network?: NetworkOverrides;
  readonly clock?: Clock;
  readonly logDestination?: DestinationStream;
  readonly routes?: FastifyPluginCallback;
}

export interface Application {
  readonly app: ReturnType<typeof buildApp>;
  readonly settings: Settings;
  readonly registry: ProviderRegistry;
  /** Runs provider code. Nothing else should: see ADR 013. */
  readonly executor: ProviderExecutor;
  readonly createContext: ContextFactory;
  /** Operational state of every source. Not the same as liveness or readiness. */
  sources(): readonly SourceStatus[];
  /** Listens and returns the address. */
  start(): Promise<string>;
  /** Marks the service not ready, then drains and closes it. */
  stop(): Promise<void>;
}

export async function createApplication(options: ApplicationOptions): Promise<Application> {
  const { env, clock = systemClock } = options;
  const secrets = loadSecrets(env);
  const settings = loadSettings(env);
  const root = createRootLogger(settings.logging.level, options.logDestination);

  const registry = await createProviderRegistry({
    loader: options.loader ?? directoryProviderLoader(settings.plugins),
    settings: settings.providers,
    validator: ajvConfigValidator,
    logger: createScopedLogger(root),
  });
  const network =
    options.scrapers === undefined
      ? createNetworkRuntime({
          ...options.network,
          limits: settings.scraper,
          clock,
          logger: createScopedLogger(root),
          env,
        })
      : undefined;
  const contexts: ContextDependencies = {
    clock,
    logger: (providerId) => createScopedLogger(root, providerId),
    scrapers: options.scrapers ?? (network as NonNullable<typeof network>).scrapers,
  };
  const executor = createInProcessExecutor({ registry, contexts });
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

  let ready = true;
  const app = buildApp({
    logger: root,
    apiKey: secrets.apiKey,
    throttle: createFailureThrottle(clock),
    isReady: () => ready,
    ...(options.routes === undefined ? {} : { routes: options.routes }),
  });
  await app.ready();

  return Object.freeze({
    app,
    settings,
    registry,
    executor,
    createContext: createContextFactory(contexts),
    sources,
    start: () => app.listen(settings.server),
    stop: async () => {
      ready = false;
      // Both drain at once, so that a long request cannot use up the whole shutdown limit.
      // Providers go first, because the calls they finish may still need the network, which gets
      // what is left of the same grace period.
      const started = performance.now();
      const drained = executor
        .close(DRAIN_GRACE_MS)
        .then(() => network?.close(Math.max(0, DRAIN_GRACE_MS - (performance.now() - started))));
      // Both finish even if one fails, so nothing is still running when this settles.
      const results = await Promise.allSettled([app.close(), drained]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  });
}
