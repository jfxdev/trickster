import { ProviderError } from '@trickster/sdk';
import type { ScraperFactory } from '../application/ports.js';

const refuse = (): Promise<never> =>
  Promise.reject(new ProviderError('UNAVAILABLE', 'No scraper is installed'));

/** Fails closed until the shared scraper of issue #3 exists. */
export const unavailableScraperFactory: ScraperFactory = Object.freeze({
  create: () => Object.freeze({ fetch: refuse, render: refuse }),
});
