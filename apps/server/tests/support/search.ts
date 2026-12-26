import { createFakeLogger } from '@trickstarr/provider-testing';
import type { ProviderManifestInput, ReleaseRef } from '@trickstarr/sdk';
import {
  createWeightedRanker,
  DEFAULT_CACHE,
  DEFAULT_RANKING,
  DEFAULT_SEARCH,
  type CacheSettings,
  type CacheStore,
  type RankingWeights,
  type ProviderIdentity,
  type SearchRequest,
  type SearchResponse,
  type SearchSettings,
} from '@trickstarr/server';
import { createCounters } from '../../src/application/instrumentation.js';
import { createReleaseGuid } from '../../src/application/identity/release-guid.js';
import { createIdentityLedger } from '../../src/application/identity/verified-identities.js';
import { createProviderCalls } from '../../src/application/provider-calls.js';
import { createProviderHealth } from '../../src/application/provider-health.js';
import { createPageLoader } from '../../src/application/search/pages.js';
import { createSearchService } from '../../src/application/search/search-service.js';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { createTokenSealer } from '../../src/infrastructure/token-sealer.js';
import {
  createFakeExecutor,
  fakeRelease,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';

export const sealerWith = (fill: number) =>
  createTokenSealer({ encryption: Buffer.alloc(32, fill), digest: Buffer.alloc(32, fill + 1) });

export const clock = { now: () => Date.now() };

export interface HarnessOptions {
  readonly providers: readonly FakeProvider[];
  readonly search?: Partial<SearchSettings>;
  readonly cache?: Partial<CacheSettings>;
  readonly store?: CacheStore;
  readonly priorities?: Readonly<Record<string, number>>;
  readonly scopes?: Readonly<Record<string, string>>;
  readonly key?: number;
  readonly weights?: Partial<RankingWeights>;
}

export const MOVIE = { category: 'movie', title: 'paper' } as const;

/** The search service around fake providers. Only the providers are fake. */
export function createHarness(options: HarnessOptions) {
  const executor = createFakeExecutor(...options.providers);
  const settings = { ...DEFAULT_SEARCH, ...options.search };
  const cache = { ...DEFAULT_CACHE, ...options.cache };
  const store = options.store ?? createMemoryStore({ clock, ...cache });
  const counters = createCounters();
  const logger = createFakeLogger();
  const calls = createProviderCalls({
    executor,
    clock,
    instrumentation: counters,
    limits: settings,
  });
  const sealer = sealerWith(options.key ?? 1);
  const shared = {
    calls,
    store,
    sealer,
    clock,
    random: () => 0,
    instrumentation: counters,
    scopeOf: (id: string) => options.scopes?.[id] ?? 'scope',
  };
  const releaseId = ({ id, version }: ProviderIdentity, ref: ReleaseRef) =>
    `${id}@${version}/${ref}`;
  const identities = createIdentityLedger({ clock, keyOf: releaseId });
  const service = createSearchService({
    ...shared,
    loader: createPageLoader({ ...shared, settings: cache }),
    ranker: createWeightedRanker({ ...DEFAULT_RANKING.weights, ...options.weights }),
    logger,
    settings,
    priorityOf: (id) => options.priorities?.[id] ?? 0,
    identities,
    releaseId: (provider, { ref }) => releaseId(provider, ref),
    guidOf: createReleaseGuid(sealerWith(9)),
  });
  const search = (request: Partial<SearchRequest> = {}, signal = new AbortController().signal) =>
    service.search({ query: MOVIE, ...request }, { signal });

  return {
    executor,
    store,
    sealer,
    service,
    calls,
    identities,
    logger,
    health: createProviderHealth({ ...shared, settings: cache }),
    search,
    counts: () => counters.snapshot().counts,
    /** Follows cursors to the end. */
    all: async (request: Partial<SearchRequest> = {}, limit = 50): Promise<SearchResponse[]> => {
      const pages: SearchResponse[] = [];
      let cursor: string | undefined;
      do {
        const page = await search({ ...request, ...(cursor === undefined ? {} : { cursor }) });
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor !== undefined && pages.length < limit);
      return pages;
    },
  };
}

export const names = ({ items }: SearchResponse) =>
  items.map(({ release }) => release.metadata.name);

export const refs = (prefix: string, count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(from + index)}`);

export const page = (list: readonly string[], nextCursor?: string) => ({
  items: list.map((ref) => fakeRelease(ref)),
  ...(nextCursor === undefined ? {} : { nextCursor }),
});

/** Serves `total` releases named `<id>0`, `<id>1` and so on, in pages of `maxPageSize`. */
export function paged(
  id: string,
  total: number,
  maxPageSize: number,
  manifest: Partial<ProviderManifestInput> = {},
): FakeProvider {
  return {
    manifest: {
      id,
      capabilities: {
        transports: ['http'],
        pagination: { mode: 'cursor', maxPageSize },
        searchFields: [],
      },
      ...manifest,
    },
    search: ({ cursor, pageSize }) => {
      const from = cursor === null ? 0 : Number(cursor);
      const to = Math.min(total, from + pageSize);
      return page(refs(id, to - from, from), to < total ? String(to) : undefined);
    },
  };
}
