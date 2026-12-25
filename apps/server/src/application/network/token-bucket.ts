import type { Clock } from '@trickster/sdk';

export interface Rate {
  readonly requestsPerSecond: number;
  readonly burst: number;
}

export interface Bucket {
  readonly key: string;
  readonly rate: Rate;
}

export type Reservation =
  | {
      readonly granted: true;
      readonly delayMs: number;
      /** Gives the place back, unless a later one was handed out meanwhile. */
      cancel(): void;
      /** Counts the place from now, for a request that is sent later than its place allowed. */
      confirm(): void;
    }
  | { readonly granted: false; readonly retryAfterMs: number };

export interface RateLimiter {
  /**
   * Takes a place in every bucket at the same moment and says how long to wait for it. Places are
   * handed out in order, so no caller is overtaken. Nothing is taken if the wait would end after
   * `notAfter`.
   */
  reserve(buckets: readonly Bucket[], notAfter: number): Reservation;
}

/**
 * Token buckets in their "virtual scheduling" form: each bucket keeps only the time at which it
 * would be full again.
 */
export function createRateLimiter(clock: Clock): RateLimiter {
  const fullAt = new Map<string, number>();

  return {
    reserve: (buckets, notAfter) => {
      const now = clock.now();
      let start = now;
      for (const { key, rate } of buckets) {
        const interval = 1000 / rate.requestsPerSecond;
        start = Math.max(start, (fullAt.get(key) ?? now) - (rate.burst - 1) * interval);
      }
      if (start > notAfter) return { granted: false, retryAfterMs: Math.ceil(start - now) };

      const places = buckets.map(({ key, rate }) => {
        const interval = 1000 / rate.requestsPerSecond;
        const before = fullAt.get(key) ?? now;
        const after = Math.max(before, start) + interval;
        fullAt.set(key, after);
        return { key, interval, before, after };
      });
      return {
        granted: true,
        delayMs: Math.ceil(start - now),
        cancel: () => {
          for (const { key, before, after } of places) {
            if (fullAt.get(key) === after) fullAt.set(key, before);
          }
        },
        confirm: () => {
          for (const { key, interval } of places) {
            fullAt.set(key, Math.max(fullAt.get(key) ?? 0, clock.now() + interval));
          }
        },
      };
    },
  };
}
