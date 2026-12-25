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

export interface CallBounds {
  /** Must already abort at the deadline. */
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
}

export type ScopedContextFactory = (entry: EnabledProvider, bounds: CallBounds) => ProviderContext;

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

/** Builds the scoped capabilities for one provider call, and ends it when its time is up. */
export function createContextFactory(dependencies: ContextDependencies): ContextFactory {
  const create = createScopedContextFactory(dependencies);
  return (entry, { signal, timeoutMs }) =>
    create(entry, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      deadline: dependencies.clock.now() + timeoutMs,
    });
}
