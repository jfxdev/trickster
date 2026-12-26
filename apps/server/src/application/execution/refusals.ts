import { isProviderError } from '@trickstarr/sdk';
import type { ScraperFactory } from '../ports.js';
import type { ExecutionErrorCode } from './provider-executor.js';

/**
 * With these a source refuses its content, as opposed to being out of reach. What it said before is
 * withdrawn.
 */
export const REFUSALS: ReadonlySet<ExecutionErrorCode> = new Set([
  'ACCESS_DENIED',
  'CHALLENGE_REQUIRED',
]);

/**
 * Counts the refusals of every source. Whoever keeps an answer notes the count from before the source was
 * asked, and uses the answer only while the count is still the same. Unlike a time, a count cannot be
 * ambiguous, and it also covers answers that were on their way when the source refused.
 */
export interface RefusalLog {
  /** Starts at 0 with every run of the process, which keeps no answers of an earlier run. */
  count(providerId: string): number;
  record(providerId: string): void;
}

export function createRefusalLog(): RefusalLog {
  // One entry per registered provider at most.
  const counts = new Map<string, number>();
  const count = (providerId: string) => counts.get(providerId) ?? 0;
  return Object.freeze<RefusalLog>({
    count,
    record: (providerId) => {
      counts.set(providerId, count(providerId) + 1);
    },
  });
}

/**
 * Notes a refusal as soon as a request meets one. The provider might report it as something else, go on
 * without what it was refused, or return only after its call has been given up.
 */
export function noticeRefusals(scrapers: ScraperFactory, refusals: RefusalLog): ScraperFactory {
  return {
    create: (manifest, call) => {
      const scraper = scrapers.create(manifest, call);
      const watched = async <T>(request: () => Promise<T>): Promise<T> => {
        try {
          return await request();
        } catch (error) {
          if (isProviderError(error) && REFUSALS.has(error.code)) refusals.record(manifest.id);
          throw error;
        }
      };
      return Object.freeze({
        fetch: (request) => watched(() => scraper.fetch(request)),
        render: (request) => watched(() => scraper.render(request)),
      } satisfies ReturnType<ScraperFactory['create']>);
    },
  };
}
