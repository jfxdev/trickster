import type { RankedResult } from '../../application/search/result.js';
import { AppError } from '../../domain/errors.js';
import type { ApiLimits, ApiServices } from '../services.js';
import { failed } from './errors.js';
import type { FeedRequest } from './request.js';

/** Searches for one request, continuations included. */
const MAX_SEARCHES = 10;

export interface FeedWindow {
  readonly items: readonly RankedResult[];
  /** Absent unless it is certain. */
  readonly total?: number;
}

/**
 * Translates `offset` and `limit` into cursors: goes through the search from its start, in pages of the greatest
 * size, and cuts out what was asked for. The pages of the providers are cached, so the way to a later offset
 * usually costs their sources nothing. How far it goes is bounded three times: by the offset, by the number of
 * searches and by the time.
 */
export async function readWindow(
  { queries, filter, offset, limit }: FeedRequest,
  { search }: Pick<ApiServices, 'search'>,
  { deadlineMs, maxResults }: ApiLimits,
  client: AbortSignal,
): Promise<FeedWindow> {
  if (offset >= maxResults) return { items: [] };
  const end = offset + limit;
  const signal = AbortSignal.any([client, AbortSignal.timeout(deadlineMs)]);
  const found: RankedResult[] = [];
  let answered = queries.length === 0;
  let certain = true;
  let searches = 0;

  const enough = () => found.length >= end || searches >= MAX_SEARCHES;
  const run = async () => {
    for (const [index, query] of queries.entries()) {
      let cursor: string | undefined;
      do {
        searches += 1;
        const response = await search.search(
          { query, ...(cursor === undefined ? {} : { cursor }) },
          { signal },
        );
        found.push(...response.items.filter(({ release }) => filter.accepts(release)));
        answered ||= response.providers.some(({ status }) => status !== 'failed');
        certain &&= !response.partial;
        cursor = response.nextCursor;
        if (enough() && (cursor !== undefined || index < queries.length - 1)) {
          certain = false;
          return;
        }
      } while (cursor !== undefined);
    }
  };
  try {
    await run();
  } catch (error) {
    const late = error instanceof AppError && error.code === 'CANCELLED' && !client.aborted;
    if (!late) throw error;
    if (found.length <= offset) throw failed(504, 'The search did not finish in time');
    certain = false;
  }
  // An empty feed would say that there is nothing, which nobody knows.
  if (!answered) throw failed(503, 'No provider could answer');
  return { items: found.slice(offset, end), ...(certain ? { total: found.length } : {}) };
}
