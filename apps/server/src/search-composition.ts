import type { Clock, Logger } from '@trickster/sdk';
import { PROVIDER_CACHE_SHARE } from './application/cache/settings.js';
import type { ProviderExecutor } from './application/execution/provider-executor.js';
import { createCounters, type Counters } from './application/instrumentation.js';
import { createProviderCalls } from './application/provider-calls.js';
import { createProviderHealth, type ProviderHealthService } from './application/provider-health.js';
import type { ProviderRegistry } from './application/provider-registry.js';
import { createWeightedRanker } from './application/ranking/weighted-ranker.js';
import { createPageLoader } from './application/search/pages.js';
import { createSearchService, type SearchService } from './application/search/search-service.js';
import { createMemoryStore } from './infrastructure/cache/memory-store.js';
import { createRedisStore } from './infrastructure/cache/redis-store.js';
import { createTieredStore } from './infrastructure/cache/tiered-store.js';
import type { Settings } from './infrastructure/config.js';
import type { Secrets } from './infrastructure/secrets.js';
import { createTokenSealer } from './infrastructure/token-sealer.js';

export interface SearchRuntimeOptions {
  readonly executor: ProviderExecutor;
  readonly registry: ProviderRegistry;
  readonly settings: Settings;
  readonly secrets: Secrets;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface SearchRuntime {
  readonly search: SearchService;
  readonly health: ProviderHealthService;
  readonly counters: Counters;
  /** Accepts no more work. What is running goes on. */
  refuse(): void;
  /** Gives up the connection to a shared cache. */
  dispose(): void;
}

/** Wires search, its caches and its cursors around an executor. */
export function createSearchRuntime(options: SearchRuntimeOptions): SearchRuntime {
  const { executor, registry, settings, secrets, clock, logger } = options;
  const instrumentation = createCounters();
  const memory = createMemoryStore({
    clock,
    maxBytes: Math.floor(settings.cache.maxBytes * (1 - PROVIDER_CACHE_SHARE)),
    maxEntries: settings.cache.maxEntries,
  });
  const redis =
    secrets.redisUrl === undefined
      ? undefined
      : createRedisStore({
          url: secrets.redisUrl,
          logger,
          onUnavailable: () => {
            instrumentation.record({ type: 'shared-cache-unavailable' });
          },
        });
  const store = redis === undefined ? memory : createTieredStore(memory, redis);

  // Derived from the API key, so that cursors survive a restart and end when the key is rotated.
  const sealer = createTokenSealer({
    encryption: secrets.apiKey.deriveKey('search-cursor'),
    digest: secrets.apiKey.deriveKey('search-fingerprint'),
  });
  const scopes = new Map(
    registry.list().map((entry) => {
      const config = entry.enabled ? JSON.stringify(entry.config) : '';
      return [entry.manifest.id, sealer.digest(`config:${config}`)];
    }),
  );
  const calls = createProviderCalls({ executor, clock, instrumentation, limits: settings.search });
  const shared = {
    executor,
    calls,
    store,
    sealer,
    clock,
    instrumentation,
    random: Math.random,
    scopeOf: (providerId: string) => scopes.get(providerId) ?? '',
  };
  const search = createSearchService({
    ...shared,
    loader: createPageLoader({ ...shared, settings: settings.cache }),
    ranker: createWeightedRanker(settings.ranking.weights),
    logger,
    settings: settings.search,
    priorityOf: (providerId) => settings.providers[providerId]?.priority ?? 0,
    // Identifies a release without revealing its reference. What can be resolved is up to #5.
    releaseId: ({ id, version }, ref) =>
      sealer.digest(JSON.stringify(['release', id, version, ref])),
  });

  return Object.freeze({
    search,
    health: createProviderHealth({ ...shared, settings: settings.cache }),
    counters: instrumentation,
    refuse: () => {
      search.close();
      calls.close();
    },
    dispose: () => redis?.close(),
  });
}
