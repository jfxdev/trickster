/** What a release is judged by. Which of them count depends on the category and the request. */
export const SIGNALS = [
  'title',
  'year',
  'language',
  'episode',
  'platform',
  'edition',
  'quality',
  'availability',
  'priority',
  'completeness',
] as const;
export type Signal = (typeof SIGNALS)[number];

export type RankingWeights = Readonly<Record<Signal, number>>;

export interface RankingSettings {
  readonly weights: RankingWeights;
}

/**
 * An exact title is worth at least 15 more than a similar one, and what nobody asked for (the last
 * three) 9 together. So these decide among equally good titles, never between a good and a bad one.
 */
export const DEFAULT_RANKING: RankingSettings = Object.freeze({
  weights: Object.freeze({
    title: 100,
    year: 25,
    language: 25,
    episode: 40,
    platform: 25,
    edition: 10,
    quality: 10,
    availability: 4,
    priority: 3,
    completeness: 2,
  }),
});

/**
 * What an operator may configure. 0 turns a signal off. The title cannot be turned off, and always
 * outweighs availability, priority and completeness together.
 */
export const WEIGHT_BOUNDS: Readonly<
  Record<Signal, { readonly min: number; readonly max: number }>
> = Object.freeze({
  title: { min: 50, max: 100 },
  year: { min: 0, max: 50 },
  language: { min: 0, max: 50 },
  episode: { min: 0, max: 50 },
  platform: { min: 0, max: 50 },
  edition: { min: 0, max: 50 },
  quality: { min: 0, max: 50 },
  availability: { min: 0, max: 15 },
  priority: { min: 0, max: 15 },
  completeness: { min: 0, max: 15 },
});
