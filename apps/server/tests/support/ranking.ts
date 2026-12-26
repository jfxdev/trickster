import {
  releaseCandidateSchema,
  searchQuerySchema,
  type Category,
  type JsonObject,
  type Release,
  type SearchQueryInput,
} from '@trickstarr/sdk';
import {
  createWeightedRanker,
  DEFAULT_RANKING,
  type RankingPreferences,
  type RankingWeights,
  type Relevance,
} from '@trickstarr/server';
import { normalizeDescribed } from '../../src/application/search/normalize.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';

export interface ReleaseOptions extends Partial<
  Pick<Release, 'infoHash' | 'sizeBytes' | 'seeders' | 'providerId'>
> {
  readonly category?: Category;
  readonly releaseDate?: string;
  readonly description?: string;
}

/** A release as the search hands it to a ranker. */
export function released(
  name: string,
  attributes: JsonObject = {},
  { releaseDate, description, providerId = 'a', ...options }: ReleaseOptions = {},
): Release {
  const { ref, ...candidate } = normalizeDescribed(
    releaseCandidateSchema.parse(
      fakeRelease('r', {
        ...options,
        metadata: {
          name,
          description: description ?? null,
          bio: null,
          releaseDate: releaseDate ?? null,
          attributes,
        },
      }),
    ),
  );
  return { id: `${providerId}/${ref}`, providerId, ...candidate };
}

export interface RankOptions {
  readonly preferences?: RankingPreferences;
  readonly priorities?: Readonly<Record<string, number>>;
  readonly weights?: Partial<RankingWeights>;
}

export function rank(
  query: SearchQueryInput,
  releases: readonly Release[],
  { preferences = {}, priorities = {}, weights = {} }: RankOptions = {},
) {
  return createWeightedRanker({ ...DEFAULT_RANKING.weights, ...weights }).rank(
    {
      query: searchQuerySchema.parse(query),
      preferences,
      priorityOf: (id) => priorities[id] ?? 0,
    },
    releases.map((release) => ({ release })),
  );
}

/** The names in order. */
export const ranking = (...args: Parameters<typeof rank>) =>
  rank(...args).map(({ item }) => item.release.metadata.name);

export function relevanceOf(
  query: SearchQueryInput,
  release: Release,
  options?: RankOptions,
): Relevance {
  const [only] = rank(query, [release], options);
  if (only === undefined) throw new Error('expected a result');
  return only.relevance;
}
