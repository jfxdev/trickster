import { CATEGORIES, type Category } from '@trickstarr/sdk';

/** Titles for each category that stand in for "what is new", which no provider can be asked for. */
export type FeedSettings = Readonly<Record<Category, readonly string[]>>;

/** With every category, this is less than what one request may search for. */
export const MAX_FEED_TITLES = 3;

/** Nobody but the operator can know what is worth watching at their sources. */
export const NO_FEED: FeedSettings = Object.freeze({ movie: [], series: [], game: [] });

export const hasFeed = (feed: FeedSettings): boolean =>
  CATEGORIES.some((category) => feed[category].length > 0);
