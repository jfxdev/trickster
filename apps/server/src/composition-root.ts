import type { Clock, Provider } from '@trickster/sdk';
import type { FastifyPluginCallback } from 'fastify';
import type { DestinationStream } from 'pino';
import { buildApp } from './api/app.js';
import { createFailureThrottle } from './api/failure-throttle.js';
import type { ProviderLoader, ScraperFactory } from './application/ports.js';
import { createContextFactory, type ContextFactory } from './application/provider-context.js';
import { createProviderRegistry, type ProviderRegistry } from './application/provider-registry.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { loadSettings, type Settings } from './infrastructure/config.js';
import { createRootLogger, createScopedLogger } from './infrastructure/logger.js';
import { loadSecrets } from './infrastructure/secrets.js';
import { staticProviderLoader } from './infrastructure/static-provider-loader.js';
import { systemClock } from './infrastructure/system-clock.js';
import { unavailableScraperFactory } from './infrastructure/unavailable-scraper.js';

// Real providers are external plugins; the official build ships none.
const BUILT_IN_PROVIDERS: readonly Provider[] = [];

export interface ApplicationOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly loader?: ProviderLoader;
  readonly scrapers?: ScraperFactory;
  readonly clock?: Clock;
  readonly logDestination?: DestinationStream;
  readonly routes?: FastifyPluginCallback;
}

export interface Application {
  readonly app: ReturnType<typeof buildApp>;
  readonly settings: Settings;
  readonly registry: ProviderRegistry;
  readonly createContext: ContextFactory;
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
  const createContext = createContextFactory({
    clock,
    logger: (providerId) => createScopedLogger(root, providerId),
    scrapers: options.scrapers ?? unavailableScraperFactory,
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
    start: () => app.listen(settings.server),
    stop: async () => {
      ready = false;
      await app.close();
    },
  });
}
