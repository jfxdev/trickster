import type { Release, SearchQuery } from '@trickstarr/sdk';
import type { RankingPreferences } from './preferences.js';
import type { Signal } from './settings.js';

export interface RankingRequest {
  readonly query: SearchQuery;
  readonly preferences: RankingPreferences;
  /** The configured priority of a provider, from -100 to 100. */
  readonly priorityOf: (providerId: string) => number;
}

/** Why a release is where it is. */
export interface Relevance {
  /** 0 to 1000. Comparable only within one search. */
  readonly score: number;
  /**
   * How well the release does by each signal that counted, from 0 to 1. `null` means that the
   * release does not say; it then counts as one half.
   */
  readonly signals: Readonly<Partial<Record<Signal, number | null>>>;
}

export interface Ranked<T> {
  readonly item: T;
  readonly relevance: Relevance;
}

/** What a ranker may add to a release, as JSON. */
export const MAX_RELEVANCE_BYTES = 256;

/**
 * Orders releases by relevance. The result depends on nothing but the arguments and the ranker's
 * configuration. It has every item exactly once; equally relevant ones stay in the order given.
 */
export interface Ranker {
  /** Differs between any two rankers that may order the same releases differently. */
  readonly fingerprint: string;
  rank<T extends { readonly release: Release }>(
    request: RankingRequest,
    items: readonly T[],
  ): readonly Ranked<T>[];
}
