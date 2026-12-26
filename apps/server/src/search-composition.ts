import type { Clock, Logger, ReleaseRef } from '@trickstarr/sdk';
import { KNOWN_RELEASES_SHARE, PROVIDER_CACHE_SHARE } from './application/cache/settings.js';
import { createReleaseGuid } from './application/identity/release-guid.js';
import { createIdentityLedger } from './application/identity/verified-identities.js';
import type { Instrumentation } from './application/instrumentation.js';
import type { ProviderIdentity } from './application/execution/provider-executor.js';
import type { CacheUsage } from './application/metrics/service-metrics.js';
import type { ProviderCalls } from './application/provider-calls.js';
import { createProviderHealth, type ProviderHealthService } from './application/provider-health.js';
import type { ProviderRegistry } from './application/provider-registry.js';
import { createWeightedRanker } from './application/ranking/weighted-ranker.js';
import { createPageLoader } from './application/search/pages.js';
import type { ArtifactResolutionService } from './application/resolution/resolution-service.js';
import { createSearchService, type SearchService } from './application/search/search-service.js';
import { createMemoryStore } from './infrastructure/cache/memory-store.js';
import { createRedisStore } from './infrastructure/cache/redis-store.js';
import { createTieredStore } from './infrastructure/cache/tiered-store.js';
import type { PluginDigests } from './domain/managed-plugin.js';
import type { Settings } from './infrastructure/config.js';
import type { Secrets } from './infrastructure/secrets.js';
import { createTokenSealer } from './infrastructure/token-sealer.js';
import { createResolutionRuntime } from './resolution-composition.js';

export interface SearchRuntimeOptions {
  readonly calls: ProviderCalls;
  readonly instrumentation: Instrumentation;
  readonly registry: ProviderRegistry;
  readonly pins?: ReadonlyMap<string, PluginDigests>;
  readonly settings: Settings;
  readonly secrets: Secrets;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface SearchRuntime {
  readonly search: SearchService;
  readonly health: ProviderHealthService;
  readonly resolution: ArtifactResolutionService;
  /** What the memory caches of search and resolution hold. */
  usage(): { readonly search: CacheUsage; readonly releases: CacheUsage };
  /** Accepts no more searches. What is running goes on. */
  refuse(): void;
  /** Gives up the connection to a shared cache. */
  dispose(): void;
}

/** Wires search, its caches and its cursors around the calls to providers. */
export function createSearchRuntime(options: SearchRuntimeOptions): SearchRuntime {
  const { calls, instrumentation, registry, settings, secrets, clock, logger } = options;
  const memory = createMemoryStore({
    clock,
    maxBytes: Math.floor(
      settings.cache.maxBytes * (1 - PROVIDER_CACHE_SHARE - KNOWN_RELEASES_SHARE),
    ),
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
  const store = redis === undefined ? memory : createTieredStore({ local: memory, shared: redis });

  // Derived from the API key, so that cursors survive a restart and end when the key is rotated.
  const sealer = createTokenSealer({
    encryption: secrets.apiKey.deriveKey('search-cursor'),
    digest: secrets.apiKey.deriveKey('search-fingerprint'),
  });
  const implementations = new Map<string, string | null>();
  const scopes = new Map(
    registry.list().map((entry) => {
      const { id } = entry.manifest;
      const config = entry.enabled ? JSON.stringify(entry.config) : '';
      const pin = options.pins?.get(id);
      const implementation =
        pin === undefined ? null : `${pin.manifestSha256}:${pin.artifactSha256}`;
      implementations.set(id, implementation);
      const key =
        implementation === null ? `config:${config}` : JSON.stringify([implementation, config]);
      return [id, sealer.digest(key)];
    }),
  );
  // Names a release in memory without revealing its reference.
  const keyOf = ({ id, version }: ProviderIdentity, ref: ReleaseRef) =>
    sealer.digest(JSON.stringify(['release', id, version, implementations.get(id), ref]));
  const identities = createIdentityLedger({ clock, keyOf });
  // Its own key too, so that a GUID, which clients keep, matches nothing else.
  const guidKey = secrets.apiKey.deriveKey('release-guid');
  const guidOf = createReleaseGuid(createTokenSealer({ encryption: guidKey, digest: guidKey }));
  const { resolution, publish, usage } = createResolutionRuntime({
    ...options,
    identities,
    guidOf,
    keyOf,
    implementationOf: (id) => implementations.get(id),
  });
  const shared = {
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
    safeMode: settings.safeMode,
    loader: createPageLoader({ ...shared, settings: settings.cache }),
    ranker: createWeightedRanker(settings.ranking.weights),
    logger,
    settings: settings.search,
    priorityOf: (providerId) => settings.providers[providerId]?.priority ?? 0,
    identities,
    releaseId: publish,
    guidOf,
  });

  return Object.freeze({
    search,
    resolution,
    health: createProviderHealth({ ...shared, store: memory, settings: settings.cache }),
    usage: () => ({ search: memory.stats(), releases: usage() }),
    refuse: () => {
      search.close();
    },
    dispose: () => redis?.close(),
  });
}
