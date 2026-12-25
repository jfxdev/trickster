import type { Clock, Provider } from '@trickster/sdk';
import type { FastifyPluginCallback } from 'fastify';
import type { DestinationStream } from 'pino';
import { buildApp } from './api/app.js';
import { createFailureThrottle } from './api/failure-throttle.js';
import type { SourceStatus } from './application/network/governor.js';
import type { ProviderLoader, ScraperFactory } from './application/ports.js';
import { createContextFactory, type ContextFactory } from './application/provider-context.js';
import { createProviderRegistry, type ProviderRegistry } from './application/provider-registry.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { loadSettings, type Settings } from './infrastructure/config.js';
import { createRootLogger, createScopedLogger } from './infrastructure/logger.js';
import { loadSecrets } from './infrastructure/secrets.js';
import {
  createNetworkRuntime,
  type NetworkOverrides,
} from './infrastructure/scraper/network-runtime.js';
import { staticProviderLoader } from './infrastructure/static-provider-loader.js';
import { systemClock } from './infrastructure/system-clock.js';

// Real providers are external plugins; the official build ships none.
const BUILT_IN_PROVIDERS: readonly Provider[] = [];

// Leaves room for the browser to close within the process's shutdown limit.
const DRAIN_GRACE_MS = 5000;

export interface ApplicationOptions {
  readonly env: NodeJS.ProcessEnv;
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
    loader: options.loader ?? staticProviderLoader(BUILT_IN_PROVIDERS),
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
  const createContext = createContextFactory({
    clock,
    logger: (providerId) => createScopedLogger(root, providerId),
    scrapers: options.scrapers ?? (network as NonNullable<typeof network>).scrapers,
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
    createContext,
    sources,
    start: () => app.listen(settings.server),
    stop: async () => {
      ready = false;
      // Both drain at once, so that a long request cannot use up the whole shutdown limit.
      const drained = network?.close(DRAIN_GRACE_MS);
      // Both finish even if one fails, so nothing is still running when this settles.
      const results = await Promise.allSettled([app.close(), drained]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  });
}
