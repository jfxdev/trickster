import { cursor as toCursor, searchPageSchema, type Clock } from '@trickster/sdk';
import type { CacheStore } from '../cache/cache-store.js';
import { createResponseCache, type Loaded } from '../cache/response-cache.js';
import { looksSensitive } from '../cache/sensitive.js';
import type { CacheSettings } from '../cache/settings.js';
import { failure } from '../execution/failure.js';
import type { ProviderExecutor } from '../execution/provider-executor.js';
import type { Instrumentation } from '../instrumentation.js';
import type { TokenSealer } from '../ports.js';
import { cacheOutcome, type ProviderCalls } from '../provider-calls.js';
import { normalizePage, type SizedPage } from './normalize.js';
import { canonicalQuery, type Participant } from './plan.js';

/** Raised when normalization changes, so that pages cached by an older server are not used. */
const FORMAT = 1;

export interface PageLoaderOptions {
  readonly executor: ProviderExecutor;
  readonly calls: ProviderCalls;
  readonly store: CacheStore;
  readonly sealer: TokenSealer;
  readonly clock: Clock;
  readonly random: () => number;
  readonly settings: Pick<
    CacheSettings,
    'searchTtlSeconds' | 'emptyTtlSeconds' | 'staleIfErrorSeconds'
  >;
  readonly instrumentation: Instrumentation;
}

export interface PageLoader {
  /** One normalized page of one provider. Never rejects. */
  load(
    participant: Participant,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<Loaded<SizedPage>>;
}

function encode({ page, bytes }: SizedPage): string | undefined {
  if (looksSensitive(page.items) || looksSensitive(page.nextCursor ?? null)) {
    return undefined;
  }
  return JSON.stringify({ page, bytes });
}

function decode(stored: unknown): SizedPage | undefined {
  const { page, bytes } = (stored ?? {}) as { page?: unknown; bytes?: unknown };
  const parsed = searchPageSchema.safeParse(page);
  return parsed.success && typeof bytes === 'number' ? { page: parsed.data, bytes } : undefined;
}

export function createPageLoader(options: PageLoaderOptions): PageLoader {
  const { executor, calls, sealer, settings, instrumentation } = options;
  const cache = createResponseCache<SizedPage>({
    store: options.store,
    maxAgeMs:
      (Math.max(settings.searchTtlSeconds, settings.emptyTtlSeconds) +
        settings.staleIfErrorSeconds) *
      1000,
    clock: options.clock,
    random: options.random,
    encode,
    decode,
  });

  return {
    load: async ({ manifest, scope, query: first }, cursor, signal) => {
      const { id, version, cachePolicy } = manifest;
      const query = Object.freeze({ ...first, cursor: cursor === null ? null : toCursor(cursor) });
      // The query is hashed, because keys may end up in the logs of a shared store.
      const fingerprint = sealer.digest(JSON.stringify([scope, canonicalQuery(query)]));
      const loaded = await cache.load({
        key: `search:${String(FORMAT)}:${id}:${version}:${fingerprint}`,
        signal,
        lifetime: ({ page }) => {
          const empty = page.items.length === 0;
          // A provider may ask for less time, never for more.
          const seconds = empty
            ? Math.min(settings.emptyTtlSeconds, cachePolicy.emptyTtlSeconds)
            : Math.min(settings.searchTtlSeconds, cachePolicy.searchTtlSeconds);
          return {
            freshMs: seconds * 1000,
            staleMs: empty ? 0 : settings.staleIfErrorSeconds * 1000,
          };
        },
        fetch: async (shared) => {
          const result = await calls.run('search', manifest, shared, (call) =>
            executor.search(manifest, query, call),
          );
          if (!result.ok) return result;
          const value = normalizePage(result.value);
          return value === undefined
            ? { ok: false, error: failure('INVALID_OUTPUT') }
            : { ok: true, value };
        },
      });
      instrumentation.record({
        type: 'cache',
        operation: 'search',
        providerId: id,
        outcome: cacheOutcome(loaded),
      });
      return loaded;
    },
  };
}
