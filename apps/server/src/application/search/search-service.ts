import type { Clock, Logger } from '@trickstarr/sdk';
import { AppError } from '../../domain/errors.js';
import type { ReleaseGuid } from '../identity/release-guid.js';
import type { VerifiedIdentities } from '../identity/verified-identities.js';
import type { Instrumentation, SearchOutcome } from '../instrumentation.js';
import type { TokenSealer } from '../ports.js';
import { MAX_RELEVANCE_BYTES, type Ranker } from '../ranking/ranker.js';
import type { ProviderCalls } from '../provider-calls.js';
import { Collector, type PublishRelease } from './collector.js';
import { createCursorCodec, type Continuation } from './cursor.js';
import { matches } from './filters.js';
import type { PageLoader } from './pages.js';
import { planSearch, type PlanningContext, type SearchPlan, type SearchRequest } from './plan.js';
import type { ProviderReport, RankedResult, SearchResponse, SearchResult } from './result.js';
import { MAX_BUFFERED_BYTES, MAX_RESPONSE_BYTES, type SearchSettings } from './settings.js';
import { firstPosition, Source } from './source.js';

/** 66 bits: a mistaken match among a few thousand releases is out of the question. */
const FINGERPRINT_LENGTH = 11;

export interface SearchServiceOptions extends Pick<PlanningContext, 'priorityOf' | 'scopeOf'> {
  readonly calls: Pick<ProviderCalls, 'providers'>;
  readonly safeMode?: boolean;
  readonly loader: PageLoader;
  readonly ranker: Ranker;
  readonly sealer: TokenSealer;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly settings: SearchSettings;
  readonly instrumentation: Instrumentation;
  /** What resolution has verified. Only this makes releases of two sources one item. */
  readonly identities: VerifiedIdentities;
  /** Issues the public ID of a release. Called once for every release returned. */
  readonly releaseId: PublishRelease;
  readonly guidOf: ReleaseGuid;
}

export interface SearchService {
  /**
   * Asks every suitable provider and merges what they return. Providers that fail are reported in
   * the response. Rejects only with `AppError`: for an invalid request or cursor, when too many
   * searches are running, on shutdown, and with `CANCELLED` when `signal` aborts.
   */
  search(
    request: SearchRequest,
    options: { readonly signal: AbortSignal },
  ): Promise<SearchResponse>;
  /** Refuses new searches. */
  close(): void;
}

/** Runs the work for every item, at most `limit` at a time. */
async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * The source whose turn it is: the one that has given least, and among equals the first in merge
 * order. No source can hold back another one's best releases, whatever its priority.
 */
function nextInTurn(sources: readonly Source[]): Source | undefined {
  let next: Source | undefined;
  for (const source of sources) {
    if (!source.open) continue;
    if (next === undefined || source.position.position < next.position.position) next = source;
  }
  return next;
}

function outcomeOf(reports: readonly ProviderReport[], partial: boolean): SearchOutcome {
  if (!partial) return 'complete';
  return reports.every(({ status }) => status === 'failed') ? 'failed' : 'partial';
}

export function createSearchService(options: SearchServiceOptions): SearchService {
  const { calls, loader, sealer, clock, logger, settings, instrumentation } = options;
  const { ranker, priorityOf, scopeOf, identities, releaseId, guidOf } = options;
  const codec = createCursorCodec({ sealer, clock, ttlSeconds: settings.cursorTtlSeconds });
  const digest = (text: string) => sealer.digest(text).slice(0, FINGERPRINT_LENGTH);
  let running = 0;
  let closed = false;

  function sourcesOf(plan: SearchPlan, continuation: Continuation | undefined): Source[] {
    const starts = new Map(continuation?.sources.map((source) => [source.id, source]));
    return plan.participants.flatMap((participant) => {
      const { id } = participant.manifest;
      const start = continuation === undefined ? firstPosition(id) : starts.get(id);
      if (start === undefined) return [];
      const { maxPagesPerSearch: maxPages, maxDepth } = settings;
      return [new Source({ participant, start, loader, maxPages, maxDepth, digest })];
    });
  }

  async function collect(
    { query }: SearchPlan,
    sources: readonly Source[],
    collector: Collector,
    allowed: number,
    signal: AbortSignal,
  ): Promise<void> {
    let buffered = 0;
    const load = async (source: Source) => {
      if (buffered >= MAX_BUFFERED_BYTES) {
        source.pause();
        return;
      }
      const bytes = await source.load(signal);
      // Not in one step with the line above, which would overwrite what others added meanwhile.
      buffered += bytes;
    };
    while (collector.size < allowed) {
      const source = nextInTurn(sources);
      if (source === undefined) return;
      if (source.empty) {
        // The others that have run out will be needed soon as well. Those that have given least go
        // first, or a provider the budget has no room for would be left out every time.
        const waiting = sources
          .filter(({ open, empty }) => open && empty)
          .sort((one, other) => one.position.position - other.position.position);
        await forEachBounded(waiting, settings.concurrency, load);
        continue;
      }
      const next = source.peek();
      const { manifest } = source.participant;
      if (next !== undefined && matches(next.candidate, query, manifest)) {
        const outcome = collector.add(manifest, next);
        // What does not fit is the first release of the next response.
        if (outcome === 'full') return;
        if (outcome === 'added') source.releases += 1;
      }
      source.advance();
    }
  }

  /** Orders one page. What is on it, and where the next one goes on, has been decided before. */
  function order(
    { query, preferences }: SearchPlan,
    results: readonly SearchResult[],
  ): readonly RankedResult[] {
    const startedAt = clock.now();
    const ranked = ranker.rank({ query, preferences, priorityOf }, results);
    instrumentation.record({
      type: 'ranking',
      category: query.category,
      releases: ranked.length,
      durationMs: clock.now() - startedAt,
    });
    return Object.freeze(
      ranked.map(({ item, relevance }) => Object.freeze({ ...item, relevance })),
    );
  }

  async function run(
    request: SearchRequest,
    caller: AbortSignal,
    signal: AbortSignal,
  ): Promise<SearchResponse> {
    const startedAt = clock.now();
    const registered = calls.providers();
    const plan = planSearch(request, {
      registered,
      priorityOf,
      scopeOf,
      ranking: ranker.fingerprint,
    });
    const { binding, query } = plan;
    const continuation =
      request.cursor === undefined ? undefined : codec.decode(binding, request.cursor);
    const sources = sourcesOf(plan, continuation);
    const collector = new Collector({
      maxBytes: MAX_RESPONSE_BYTES - query.pageSize * MAX_RELEVANCE_BYTES,
      seen: continuation?.seen ?? [],
      identities,
      digest,
      releaseId,
      guidOf,
    });
    const before = continuation?.returned ?? 0;
    const left = settings.maxResults - before;

    await collect(plan, sources, collector, Math.min(query.pageSize, left), signal);

    const finish = (outcome: SearchOutcome) => {
      const summary = {
        outcome,
        continued: continuation !== undefined,
        durationMs: clock.now() - startedAt,
        results: collector.size,
        duplicates: collector.duplicates,
      };
      instrumentation.record({ type: 'search', ...summary });
      logger.debug('search finished', { ...summary, providers: sources.length });
    };
    if (caller.aborted) {
      finish('cancelled');
      throw new AppError('CANCELLED', 'The search was cancelled');
    }

    const { seen } = collector;
    const returned = before + collector.size;
    if (returned >= settings.maxResults) {
      for (const source of sources) if (source.hasMore) source.truncate('result-limit');
    }
    const reports = sources.map((source) => source.report());
    for (const { provider, truncated: reason } of reports) {
      if (reason === undefined) continue;
      instrumentation.record({ type: 'truncated', providerId: provider.id, reason });
    }
    const items = order(plan, collector.results());
    const unfinished = sources.filter(({ hasMore }) => hasMore).map(({ position }) => position);
    const partial = reports.some((r) => r.status !== 'ok' || r.truncated !== undefined);
    finish(outcomeOf(reports, partial));
    return Object.freeze({
      items,
      ...(unfinished.length === 0
        ? {}
        : { nextCursor: codec.encode(binding, { sources: unfinished, returned, seen }) }),
      providers: Object.freeze(reports),
      partial,
      stale: items.some((item) => item.stale || item.alternatives.some(({ stale }) => stale)),
    });
  }

  function refusalOf(error: unknown) {
    if (!(error instanceof AppError)) return undefined;
    switch (error.code) {
      case 'INVALID_QUERY':
      case 'UNKNOWN_PROVIDER':
        return 'invalid-request';
      case 'INVALID_CURSOR':
      case 'EXPIRED_CURSOR':
      case 'CURSOR_MISMATCH':
        return 'invalid-cursor';
      case 'OVERLOADED':
        return 'overloaded';
      case 'UNAVAILABLE':
        return 'closing';
      default:
        return undefined;
    }
  }

  async function admitted(request: SearchRequest, caller: AbortSignal): Promise<SearchResponse> {
    if (closed) throw new AppError('UNAVAILABLE', 'The service is shutting down');
    if (options.safeMode === true) {
      throw new AppError('UNAVAILABLE', 'External providers are unavailable in safe mode');
    }
    if (running >= settings.maxSearches) {
      throw new AppError('OVERLOADED', 'Too many searches are running');
    }
    running += 1;
    const expiry = new AbortController();
    const timer = setTimeout(() => {
      expiry.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    }, settings.deadlineMs);
    try {
      return await run(request, caller, AbortSignal.any([caller, expiry.signal]));
    } finally {
      clearTimeout(timer);
      running -= 1;
    }
  }

  return Object.freeze<SearchService>({
    search: async (request, { signal }) => {
      try {
        return await admitted(request, signal);
      } catch (error) {
        const reason = options.safeMode === true ? undefined : refusalOf(error);
        if (reason !== undefined) instrumentation.record({ type: 'refused-search', reason });
        throw error;
      }
    },
    close: () => {
      closed = true;
    },
  });
}
