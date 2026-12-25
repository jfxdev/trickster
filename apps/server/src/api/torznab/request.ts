import { CATEGORIES, MAX_PAGE_SIZE, type Category, type SearchQueryInput } from '@trickster/sdk';
import { filterFor, type CategoryFilter } from './categories.js';
import { incorrect, missing, noSuchFunction, notAvailable } from './errors.js';

/** Query parameters after validation of the route, which refuses repeated ones. */
export type TorznabParameters = Readonly<Partial<Record<string, string>>>;

export interface FeedRequest {
  /** One query for each category to search, in this order. None if nothing can match. */
  readonly queries: readonly SearchQueryInput[];
  readonly filter: CategoryFilter;
  readonly offset: number;
  readonly limit: number;
}

export type TorznabRequest =
  { readonly type: 'caps' } | { readonly type: 'feed'; readonly feed: FeedRequest };

/** Which categories a function searches, and which parameters beyond `q` it reads. */
const FUNCTIONS: Readonly<
  Partial<Record<string, { readonly categories: readonly Category[]; readonly tv?: true }>>
> = {
  search: { categories: CATEGORIES },
  movie: { categories: ['movie'] },
  tvsearch: { categories: ['series'], tv: true },
};

/** Identifiers clients know. No provider can search by them, so they are not advertised. */
const IDENTIFIERS = 'imdbid tmdbid tvdbid tvmazeid traktid doubanid rid tvrageid wikidataid'.split(
  ' ',
);

function whole(
  parameters: TorznabParameters,
  name: string,
  pattern = /^(\d{1,9})$/,
): number | undefined {
  const text = parameters[name]?.trim() ?? '';
  if (text === '') return undefined;
  const [, digits] = pattern.exec(text) ?? [];
  if (digits === undefined) throw incorrect(name);
  return Number(digits);
}

function readCategories(text = ''): readonly number[] {
  const parts = text.split(',').flatMap((part) => part.trim() || []);
  if (parts.length > 100 || parts.some((part) => !/^\d{1,9}$/.test(part))) throw incorrect('cat');
  return parts.map(Number);
}

/**
 * Reads a request, without regard to the values of parameters that are not supported. `supported` are the
 * categories that an enabled provider has. Throws `TorznabError`.
 */
export function readRequest(
  parameters: TorznabParameters,
  supported: readonly Category[],
): TorznabRequest {
  const name = parameters['t']?.toLowerCase() ?? '';
  if (name === '') throw missing('t');
  if (!['', 'xml'].includes(parameters['o']?.toLowerCase() ?? '')) throw incorrect('o');
  if (name === 'caps') return { type: 'caps' };
  const known = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
  if (known === undefined) throw noSuchFunction();

  const available = known.categories.filter((category) => supported.includes(category));
  if (available.length === 0) throw notAvailable();
  const ids = readCategories(parameters['cat']);
  const filter = filterFor(ids);
  const chosen = available.filter(
    (category) => ids.length === 0 || filter.categories.has(category),
  );
  const offset = whole(parameters, 'offset') ?? 0;
  const limit = whole(parameters, 'limit') ?? MAX_PAGE_SIZE;
  if (limit === 0) throw incorrect('limit');
  const feed = { filter, offset, limit: Math.min(limit, MAX_PAGE_SIZE) };

  const single = known.categories.length === 1;
  const year = single ? whole(parameters, 'year') : undefined;
  const season = known.tv ? whole(parameters, 'season', /^s?(\d{1,4})$/i) : undefined;
  const episode = known.tv ? whole(parameters, 'ep', /^e?(\d{1,4})$/i) : undefined;
  const title = parameters['q']?.trim() ?? '';
  if (title === '') {
    // Without a title this asks for what is new, which no provider can tell. That is no error: clients ask it
    // regularly. But "not found" would be a wrong answer to a question about one work.
    const specific = [...IDENTIFIERS, 'season', 'ep'].some((key) => (parameters[key] ?? '') !== '');
    if (specific) throw missing('q');
    return { type: 'feed', feed: { ...feed, queries: [] } };
  }
  const common = {
    title,
    pageSize: MAX_PAGE_SIZE,
    ...(year === undefined ? {} : { year }),
  };
  const queries = chosen.map((category): SearchQueryInput => {
    if (category !== 'series') return { category, ...common };
    return {
      category,
      ...common,
      ...(season === undefined ? {} : { season }),
      ...(episode === undefined ? {} : { episode }),
    };
  });
  return { type: 'feed', feed: { ...feed, queries } };
}
