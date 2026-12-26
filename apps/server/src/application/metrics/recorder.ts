import type { ApplicationEvent, OperationalEvent } from '../instrumentation.js';
import { createCounter, createDurations, type MetricFamily } from './families.js';

/** From an answer out of the cache to a call that uses up its whole deadline. */
const CALL_BOUNDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const RANKING_BOUNDS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5];

export interface MetricsRecorder {
  readonly record: (event: ApplicationEvent | OperationalEvent) => void;
  families(): readonly MetricFamily[];
}

/** Turns events into totals since startup. Never sees a query, a reference, an address or a secret. */
export function createMetricsRecorder(): MetricsRecorder {
  const httpRequests = createCounter(
    'trickstarr_http_requests_total',
    'Answered HTTP requests by route pattern',
  );
  const httpDurations = createDurations(
    'trickstarr_http_request_duration_seconds',
    'Time until an HTTP request was answered',
    CALL_BOUNDS,
  );
  const refusedRequests = createCounter(
    'trickstarr_http_requests_refused_total',
    'Authenticated requests refused by the limits of the API',
  );
  const wrongCredentials = createCounter(
    'trickstarr_wrong_credentials_total',
    'Attempts with a wrong credential',
  );
  const searches = createCounter(
    'trickstarr_searches_total',
    'Pages of searches by how complete they were',
  );
  const searchDurations = createDurations(
    'trickstarr_search_duration_seconds',
    'Time for one page of a search, over all providers',
    CALL_BOUNDS,
  );
  const results = createCounter(
    'trickstarr_search_results_total',
    'Releases returned by searches',
    true,
  );
  const duplicates = createCounter(
    'trickstarr_search_duplicates_total',
    'Releases merged into another one',
    true,
  );
  const refusedSearches = createCounter(
    'trickstarr_searches_refused_total',
    'Searches that were not started',
  );
  const rankings = createDurations(
    'trickstarr_ranking_duration_seconds',
    'Time for ordering one page',
    RANKING_BOUNDS,
  );
  const calls = createCounter(
    'trickstarr_provider_calls_total',
    'Calls of providers. Each search call asks for one page',
  );
  const callDurations = createDurations(
    'trickstarr_provider_call_duration_seconds',
    'Time for a call of a provider, including its wait for a slot',
    CALL_BOUNDS,
  );
  const truncated = createCounter(
    'trickstarr_provider_truncated_total',
    'Searches that stopped following a provider that had more to offer',
  );
  const cache = createCounter('trickstarr_cache_requests_total', 'Lookups in the response cache');
  const sharedCache = createCounter(
    'trickstarr_shared_cache_unavailable_total',
    'Commands to Redis that failed or were not tried',
    true,
  );
  const resolutions = createCounter(
    'trickstarr_resolutions_total',
    'Resolutions by what is known about the artifact, or why there is none',
  );
  const coalesced = createCounter(
    'trickstarr_resolutions_coalesced_total',
    'Resolutions that shared the call of an identical one',
    true,
  );
  const resolutionDurations = createDurations(
    'trickstarr_resolution_duration_seconds',
    'Time for a resolution',
    CALL_BOUNDS,
  );
  const waits = createDurations(
    'trickstarr_wait_seconds',
    'Time spent waiting for a slot or for a rate limit of this service',
    CALL_BOUNDS,
  );
  const sourceCalls = createCounter(
    'trickstarr_source_calls_total',
    'Calls to sources over the network by what they say about the source',
  );
  const sourceRetries = createCounter(
    'trickstarr_source_retries_total',
    'Requests to sources that were tried again',
  );
  const refusedCalls = createCounter(
    'trickstarr_source_calls_refused_total',
    'Calls to sources that this service held back',
  );
  const published = [
    ...[httpRequests, httpDurations, refusedRequests, wrongCredentials],
    ...[searches, searchDurations, results, duplicates, refusedSearches, rankings],
    ...[calls, callDurations, truncated, cache, sharedCache],
    ...[resolutions, coalesced, resolutionDurations],
    ...[waits, sourceCalls, sourceRetries, refusedCalls],
  ];

  return Object.freeze<MetricsRecorder>({
    record: (event) => {
      switch (event.type) {
        case 'http-request': {
          const { method, route, statusCode } = event;
          httpRequests.add({ method, route, status: String(statusCode) });
          httpDurations.observe({ route }, event.durationMs);
          return;
        }
        case 'refused-request':
          refusedRequests.add({ reason: event.reason });
          return;
        case 'wrong-credential':
          wrongCredentials.add({ credential: event.credential });
          return;
        case 'search':
          searches.add({ page: event.continued ? 'next' : 'first', outcome: event.outcome });
          results.add({}, event.results);
          duplicates.add({}, event.duplicates);
          searchDurations.observe({}, event.durationMs);
          return;
        case 'refused-search':
          refusedSearches.add({ reason: event.reason });
          return;
        case 'ranking':
          rankings.observe({ category: event.category }, event.durationMs);
          return;
        case 'provider-call': {
          const { providerId: provider, operation, outcome } = event;
          calls.add({ provider, operation, outcome });
          callDurations.observe({ provider, operation }, event.durationMs);
          return;
        }
        case 'truncated':
          truncated.add({ provider: event.providerId, reason: event.reason });
          return;
        case 'cache': {
          const { providerId: provider, operation, outcome } = event;
          cache.add({ provider, operation, outcome });
          return;
        }
        case 'shared-cache-unavailable':
          sharedCache.add();
          return;
        case 'resolution':
          resolutions.add({ outcome: event.outcome });
          if (event.coalesced) coalesced.add();
          resolutionDurations.observe({}, event.durationMs);
          return;
        case 'wait':
          waits.observe({ for: event.for }, event.durationMs);
          return;
        case 'source-call':
          sourceCalls.add({ provider: event.providerId, outcome: event.outcome });
          return;
        case 'source-retry':
          sourceRetries.add({ provider: event.providerId });
          return;
        case 'source-refused':
          refusedCalls.add({ provider: event.providerId, reason: event.reason });
      }
    },
    families: () => published.map((metric) => metric.family()),
  });
}
