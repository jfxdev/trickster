import {
  providerHealthSchema,
  type Clock,
  type ProviderHealth,
  type ProviderManifest,
} from '@trickster/sdk';
import { AppError } from '../domain/errors.js';
import type { CacheStore } from './cache/cache-store.js';
import { createResponseCache, type Loaded } from './cache/response-cache.js';
import { looksSensitive } from './cache/sensitive.js';
import type { CacheSettings } from './cache/settings.js';
import type { ProviderExecutor } from './execution/provider-executor.js';
import type { Instrumentation } from './instrumentation.js';
import { cacheOutcome, type ProviderCalls } from './provider-calls.js';

export interface ProviderHealthOptions {
  readonly executor: ProviderExecutor;
  readonly calls: ProviderCalls;
  readonly store: CacheStore;
  readonly clock: Clock;
  readonly random: () => number;
  readonly settings: Pick<CacheSettings, 'healthTtlSeconds'>;
  readonly instrumentation: Instrumentation;
  readonly scopeOf: (providerId: string) => string;
}

export interface ProviderHealthService {
  /**
   * The provider's own probe of its source, or a recent successful one from the cache. A failed probe
   * is returned as it is and never cached. Rejects with `UNKNOWN_PROVIDER` only.
   */
  check(providerId: string, signal: AbortSignal): Promise<Loaded<ProviderHealth>>;
}

export function createProviderHealth(options: ProviderHealthOptions): ProviderHealthService {
  const { executor, calls, store, clock, random, settings, instrumentation, scopeOf } = options;
  const cache = createResponseCache<ProviderHealth>({
    store,
    maxAgeMs: settings.healthTtlSeconds * 1000,
    clock,
    random,
    // The message is free text of the provider.
    encode: (health) =>
      looksSensitive(health.message ?? null) ? undefined : JSON.stringify(health),
    decode: (stored) => providerHealthSchema.safeParse(stored).data,
  });
  const lifetimeOf = ({ cachePolicy }: ProviderManifest) => ({
    freshMs: Math.min(settings.healthTtlSeconds, cachePolicy.healthTtlSeconds) * 1000,
    // An old probe says nothing about now.
    staleMs: 0,
  });

  return {
    check: async (providerId, signal) => {
      const manifest = executor
        .providers()
        .find((status) => status.manifest.id === providerId)?.manifest;
      if (manifest === undefined) throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
      const loaded = await cache.load({
        key: `health:1:${manifest.id}:${manifest.version}:${scopeOf(providerId)}`,
        signal,
        lifetime: () => lifetimeOf(manifest),
        fetch: (shared) =>
          calls.run('health', manifest, shared, (call) => executor.health(manifest, call)),
      });
      instrumentation.record({
        type: 'cache',
        operation: 'health',
        providerId,
        outcome: cacheOutcome(loaded),
      });
      return loaded;
    },
  };
}
