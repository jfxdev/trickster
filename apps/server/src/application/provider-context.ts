import type { Clock, ProviderContext } from '@trickster/sdk';
import type { CacheFactory, ProviderLoggerFactory, ScraperFactory } from './ports.js';
import type { EnabledProvider } from './provider-registry.js';

export interface ContextDependencies {
  readonly clock: Clock;
  readonly logger: ProviderLoggerFactory;
  readonly scrapers: ScraperFactory;
  readonly caches?: CacheFactory;
}

export interface CallOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export type ContextFactory = (entry: EnabledProvider, call: CallOptions) => ProviderContext;

/** Builds the scoped capabilities for one provider call. */
export function createContextFactory(dependencies: ContextDependencies): ContextFactory {
  const { clock, logger, scrapers, caches } = dependencies;
  return ({ manifest, config }, { signal, timeoutMs }) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const deadline = clock.now() + timeoutMs;
    return Object.freeze({
      config,
      clock,
      signal: bounded,
      deadline,
      logger: logger(manifest.id),
      scraper: scrapers.create(manifest, { signal: bounded, deadline }),
      ...(caches === undefined ? {} : { cache: caches.create(manifest) }),
    });
  };
}
