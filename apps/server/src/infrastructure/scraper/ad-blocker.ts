import { FiltersEngine, Request, type RequestType } from '@ghostery/adblocker';

export interface FilteredRequest {
  readonly url: string;
  /** The URL of the frame that made the request. */
  readonly sourceUrl: string;
  /** Playwright's resource type. */
  readonly type: string;
}

export interface AdBlocker {
  blocks(request: FilteredRequest): boolean;
}

const TYPES: Readonly<Record<string, RequestType>> = {
  document: 'sub_frame',
  stylesheet: 'stylesheet',
  script: 'script',
  xhr: 'xhr',
  fetch: 'fetch',
  eventsource: 'other',
  manifest: 'other',
};

/**
 * Network filtering only: nothing is injected into pages. It keeps advertising and tracking
 * requests out of a render, within the hosts a provider is already allowed to reach.
 */
export function createAdBlocker(lists: readonly string[]): AdBlocker {
  const engine = FiltersEngine.parse(lists.join('\n'), { loadCosmeticFilters: false });
  return {
    blocks: ({ url, sourceUrl, type }) =>
      engine.match(Request.fromRawDetails({ url, sourceUrl, type: TYPES[type] ?? 'other' })).match,
  };
}
