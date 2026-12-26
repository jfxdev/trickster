import type { Clock, ProviderContext } from '@trickstarr/sdk';
import type { CacheFactory, ProviderLoggerFactory, ScraperFactory } from './ports.js';
import type { EnabledProvider } from './provider-registry.js';

export interface ContextDependencies {
  readonly clock: Clock;
  readonly logger: ProviderLoggerFactory;
  readonly scrapers: ScraperFactory;
  readonly caches?: CacheFactory;
}

export interface CallBounds {
  /** Must already abort at the deadline. */
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
}

export type ScopedContextFactory = (
  entry: Pick<EnabledProvider, 'manifest' | 'config'>,
  bounds: CallBounds,
) => ProviderContext;

/** Builds the scoped capabilities for a call whose time is kept by the caller. */
export function createScopedContextFactory(
  dependencies: ContextDependencies,
): ScopedContextFactory {
  const { clock, logger, scrapers, caches } = dependencies;
  return ({ manifest, config }, { signal, deadline }) =>
    Object.freeze({
      config,
      clock,
      signal,
      deadline,
      logger: logger(manifest.id),
      scraper: scrapers.create(manifest, { signal, deadline }),
      ...(caches === undefined ? {} : { cache: caches.create(manifest) }),
    });
}
