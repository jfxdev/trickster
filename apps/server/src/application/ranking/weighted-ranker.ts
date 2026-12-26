import type { Release } from '@trickstarr/sdk';
import type { Ranked, Ranker, RankingRequest, Relevance } from './ranker.js';
import { SIGNALS, type RankingWeights, type Signal } from './settings.js';
import { evidenceOf, measuresFor } from './signals.js';

/** Raised when the same weights may lead to another order, so that older cursors are refused. */
const VERSION = 1;
const MAX_SCORE = 1000;
/** What counts for a release that does not say: worse than a match, better than a mismatch. */
const NEUTRAL = 0.5;

const rounded = (value: number) => Math.round(value * 1000) / 1000;

/** The score is the weighted mean of the signals that count. No signal can veto a release. */
export function createWeightedRanker(weights: RankingWeights): Ranker {
  function scorerFor(request: RankingRequest): (release: Release) => Relevance {
    const measures = [...measuresFor(request)].filter(([signal]) => weights[signal] > 0);
    const total = measures.reduce((sum, [signal]) => sum + weights[signal], 0);
    return (release) => {
      // The executor admits no such release. Rules of another category would mean nothing here.
      if (release.category !== request.query.category) {
        return Object.freeze({ score: 0, signals: Object.freeze({}) });
      }
      const evidence = evidenceOf(release, request);
      const signals: Partial<Record<Signal, number | null>> = {};
      let sum = 0;
      for (const [signal, measure] of measures) {
        const measured = measure(evidence);
        const value = measured === null ? null : rounded(measured);
        signals[signal] = value;
        sum += weights[signal] * (value ?? NEUTRAL);
      }
      return Object.freeze({
        score: Math.round((MAX_SCORE * sum) / total),
        signals: Object.freeze(signals),
      });
    };
  }

  return Object.freeze<Ranker>({
    fingerprint: JSON.stringify(['weighted', VERSION, SIGNALS.map((signal) => weights[signal])]),
    rank: (request, items) => {
      const score = scorerFor(request);
      const ranked = items.map((item): Ranked<typeof item> => ({
        item,
        relevance: score(item.release),
      }));
      // Sorting is stable, which keeps the fair order of the merge among equals.
      return ranked.sort((one, other) => other.relevance.score - one.relevance.score);
    },
  });
}
