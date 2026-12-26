import type { Clock } from '@trickstarr/sdk';
import { createRateLimiter } from '../network/token-bucket.js';
import type { ApiSettings } from './settings.js';

/** Requests that may come at once after a quiet period. */
const MAX_BURST = 60;
/** How soon a place is likely to be free again. A guess, because requests take up to a minute. */
const OVERLOAD_RETRY_MS = 1000;
/** Such a short wait is forgiven, also because time goes on between two looks at the clock. It still counts. */
const TOLERANCE_MS = 50;

export type Admission =
  | {
      readonly admitted: true;
      /** Call it once the request is over. */
      release(): void;
    }
  | {
      readonly admitted: false;
      readonly reason: 'rate' | 'overload';
      readonly retryAfterMs: number;
    };

export interface AdmissionControl {
  admit(): Admission;
}

/**
 * The first of several limits: it bounds what waits in this process. What searches and calls of providers may
 * cost is limited behind it, by the search service, `ProviderCalls` and the network governor.
 */
export function createAdmissionControl(clock: Clock, settings: ApiSettings): AdmissionControl {
  const { maxConcurrentRequests, requestsPerMinute } = settings;
  const limiter = createRateLimiter(clock);
  const bucket = {
    key: 'api',
    rate: {
      requestsPerSecond: requestsPerMinute / 60,
      burst: Math.min(MAX_BURST, requestsPerMinute),
    },
  };
  let running = 0;

  return Object.freeze<AdmissionControl>({
    admit: () => {
      if (running >= maxConcurrentRequests) {
        return { admitted: false, reason: 'overload', retryAfterMs: OVERLOAD_RETRY_MS };
      }
      const place = limiter.reserve([bucket], clock.now() + TOLERANCE_MS);
      if (!place.granted) {
        return { admitted: false, reason: 'rate', retryAfterMs: place.retryAfterMs };
      }
      running += 1;
      return {
        admitted: true,
        release: () => {
          running -= 1;
        },
      };
    },
  });
}
