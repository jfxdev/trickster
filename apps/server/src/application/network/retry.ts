import type { Clock } from '@trickstarr/sdk';

const BASE_MS = 500;
const CAP_MS = 8000;

/** Capped exponential backoff with jitter. `random` is in [0, 1). */
export function backoffMs(attempt: number, random: number): number {
  return Math.round(Math.min(CAP_MS, BASE_MS * 2 ** attempt) * (0.5 + random / 2));
}

/** Reads a `Retry-After` header: seconds or an HTTP date. */
export function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  if (!/^[A-Za-z]{3},/.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export interface RetryBudget {
  /** Claims one retry, or refuses once a source has used up its share. */
  take(providerId: string): boolean;
}

export function createRetryBudget(clock: Clock, perWindow = 10, windowMs = 60_000): RetryBudget {
  const windows = new Map<string, { used: number; resetAt: number }>();
  return {
    take: (providerId) => {
      let window = windows.get(providerId);
      if (window === undefined || window.resetAt <= clock.now()) {
        window = { used: 0, resetAt: clock.now() + windowMs };
        windows.set(providerId, window);
      }
      if (window.used >= perWindow) return false;
      window.used += 1;
      return true;
    },
  };
}
