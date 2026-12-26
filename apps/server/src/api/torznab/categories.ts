import { readAttributes, type Category, type Release } from '@trickstarr/sdk';

interface TorznabCategory {
  readonly id: number;
  readonly name: string;
  readonly subcategories?: readonly TorznabCategory[];
}

const MOVIES = 2000;
const TV = 5000;
const CONSOLE = 1000;
const PC = 4000;
const PC_GAMES = 4050;
/** Numbers from 100000 are for categories of one indexer. Torznab has none for games as such. */
const OTHER_GAMES = 100_000;

const BY_CATEGORY: Readonly<Record<Category, readonly TorznabCategory[]>> = {
  movie: [{ id: MOVIES, name: 'Movies' }],
  series: [{ id: TV, name: 'TV' }],
  game: [
    { id: CONSOLE, name: 'Console' },
    { id: PC, name: 'PC', subcategories: [{ id: PC_GAMES, name: 'PC/Games' }] },
    { id: OTHER_GAMES, name: 'Games, platform not stated' },
  ],
};
const COMPUTER = /\b(?:pc|windows|win ?(?:32|64)|linux|mac(?:os| os x)?|steam ?(?:deck|os))\b/i;

export const advertised = (categories: readonly Category[]): readonly TorznabCategory[] =>
  categories.flatMap((category) => BY_CATEGORY[category]);

/** The Torznab categories of a release, from what its source says and nothing else. */
export function categoriesOf({ category, metadata }: Release): readonly number[] {
  if (category === 'movie') return [MOVIES];
  if (category === 'series') return [TV];
  const { platform } = readAttributes('game', metadata.attributes);
  if (platform === undefined) return [OTHER_GAMES];
  return COMPUTER.test(platform) ? [PC, PC_GAMES] : [CONSOLE];
}

/** `undefined` for a number that nothing here corresponds to, such as that of music. */
function categoryOf(id: number): Category | undefined {
  // Subcategories of movies and TV stand for a quality, which cannot be searched for.
  const main = Math.floor(id / 1000) * 1000;
  if (main === MOVIES) return 'movie';
  if (main === TV) return 'series';
  return main === CONSOLE || [PC, PC_GAMES, OTHER_GAMES].includes(id) ? 'game' : undefined;
}

export interface CategoryFilter {
  readonly categories: ReadonlySet<Category>;
  /** Leaves out games that are known to be for another kind of platform. */
  accepts(release: Release): boolean;
}

/** `ids` as requested. An empty list means that the client does not care. */
export function filterFor(ids: readonly number[]): CategoryFilter {
  const wanted = (id: number) =>
    ids.some((asked) => asked === id || Math.floor(asked / 1000) * 1000 === id);
  return {
    categories: new Set(ids.flatMap((id) => categoryOf(id) ?? [])),
    accepts: (release) => {
      if (ids.length === 0 || release.category !== 'game') return true;
      const own = categoriesOf(release);
      return own.includes(OTHER_GAMES) || own.some(wanted);
    },
  };
}
