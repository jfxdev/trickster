import { CATEGORIES, MAX_PAGE_SIZE, type Category, type SearchQueryInput } from '@trickstarr/sdk';
import { hasFeed, type FeedSettings } from '../../application/search/feed.js';
import { filterFor, type CategoryFilter } from './categories.js';
import { incorrect, missing, noFeed, noSuchFunction, notAvailable } from './errors.js';

/** Query parameters after validation of the route, which refuses repeated ones. */
export type TorznabParameters = Readonly<Partial<Record<string, string>>>;

export interface FeedRequest {
  /** What to search for, in this order. None if nothing can match. */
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

type MovieQuery = SearchQueryInput & { readonly category: 'movie' };

/**
 * Radarr writes the year behind the title, where some sources find nothing. But a title can end in a year itself. So
 * both readings are searched. Not for series: their year is that of the first episode, while releases state their own.
 */
function movieQueries(query: MovieQuery): readonly MovieQuery[] {
  const [, title, year] = /^(.*\S)\s+\(?((?:18|19|20)\d\d)\)?$/.exec(query.title) ?? [];
  if (title === undefined || query.year !== undefined) return [query];
  return [{ ...query, title, year: Number(year) }, query];
}

/**
 * Reads a request, without regard to the values of parameters that are not supported. `supported` are the
 * categories that an enabled provider has, and `newest` what to search for when a client asks for what is new.
 * Throws `TorznabError`.
 */
export function readRequest(
  parameters: TorznabParameters,
  supported: readonly Category[],
  newest: FeedSettings,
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
    // "Not found" would be a wrong answer to a question about one work.
    const specific = [...IDENTIFIERS, 'season', 'ep'].some((key) => (parameters[key] ?? '') !== '');
    if (specific) throw missing('q');
    // Without a title this asks for what is new, which no provider can tell. Applications ask it when they are set
    // up, and refuse an indexer that has nothing. So the answer says what is missing, until the operator has
    // chosen something. After that it is no error if a category has no titles: clients ask regularly, and stop
    // using an indexer that fails.
    if (chosen.length > 0 && !hasFeed(newest)) throw noFeed();
    const queries = chosen.flatMap((category) =>
      newest[category].map((title) => ({ category, title, pageSize: MAX_PAGE_SIZE })),
    );
    return { type: 'feed', feed: { ...feed, queries } };
  }
  const common = {
    title,
    pageSize: MAX_PAGE_SIZE,
    ...(year === undefined ? {} : { year }),
  };
  const queries = chosen.flatMap((category): readonly SearchQueryInput[] => {
    if (category === 'movie') return movieQueries({ category, ...common });
    if (category === 'game') return [{ category, ...common }];
    return [
      {
        category,
        ...common,
        ...(season === undefined ? {} : { season }),
        ...(episode === undefined ? {} : { episode }),
      },
    ];
  });
  return { type: 'feed', feed: { ...feed, queries } };
}
