import { readBoundedJson, type JsonLimits, type Logger, type ScopedCache } from '@trickstarr/sdk';
import type { CacheFactory, ProviderLoggerFactory } from '../ports.js';
import type { CacheStore } from './cache-store.js';
import { looksSensitive } from './sensitive.js';

const MAX_TTL_SECONDS = 86_400;
const MAX_KEY_LENGTH = 512;
const VALUE_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 12,
  maxKeys: 10_000,
  maxArrayLength: 10_000,
  maxStringLength: 65_536,
  maxBytes: 262_144,
});

/**
 * The `context.cache` of each provider version. It lives in this process only. What it refuses to
 * keep is a cache miss later on, never an error for the provider. `store` must be one in memory.
 */
export function createProviderCaches(
  store: CacheStore,
  loggers: ProviderLoggerFactory,
): CacheFactory {
  const create = (id: string, version: string, logger: Logger): ScopedCache => {
    const refuse = (reason: string) => {
      logger.warn('value not cached', { reason });
    };
    const scoped = (key: string) => `${id}@${version}:${key}`;
    return Object.freeze<ScopedCache>({
      get: async (key) => {
        const text = await store.get(scoped(key));
        if (text === undefined) return undefined;
        const stored = readBoundedJson(JSON.parse(text), VALUE_LIMITS);
        return stored.ok ? stored.value : undefined;
      },
      set: async (key, value, ttlSeconds) => {
        // An older value must not outlive a newer one that could not be kept.
        await store.delete(scoped(key));
        if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH) {
          refuse('the key is too long');
          return;
        }
        if (!(ttlSeconds > 0)) return;
        const bounded = readBoundedJson(value, VALUE_LIMITS);
        if (!bounded.ok) {
          refuse(bounded.issue);
        } else if (looksSensitive(bounded.value)) {
          refuse('it seems to hold a credential');
        } else {
          const ttlMs = Math.min(ttlSeconds, MAX_TTL_SECONDS) * 1000;
          await store.set(scoped(key), JSON.stringify(bounded.value), ttlMs);
        }
      },
      delete: (key) => store.delete(scoped(key)),
    });
  };
  return { create: ({ id, version }) => create(id, version, loggers(id)) };
}
