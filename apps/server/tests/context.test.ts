import {
  createFakeClock,
  createFakeCache,
  createFakeLogger,
  createFixtureScraper,
} from '@trickstarr/provider-testing';
import { assertActive } from '@trickstarr/sdk';
import type { ScraperFactory } from '@trickstarr/server';
import { describe, expect, it } from 'vitest';
import { createScopedContextFactory } from '../src/application/provider-context.js';
import { systemClock } from '../src/infrastructure/system-clock.js';
import { sampleProvider } from '../../../tests/support/sample-provider.js';

const provider = sampleProvider();
const entry = { manifest: provider.manifest, config: {} };
const scrapers: ScraperFactory = {
  create: (manifest, call) => createFixtureScraper({ manifest, signal: call.signal }),
};
const factory = createScopedContextFactory({
  clock: systemClock,
  logger: () => createFakeLogger(),
  scrapers,
});

describe('context factory', () => {
  it('scopes the deadline and the signal to the call', () => {
    const controller = new AbortController();
    const deadline = Date.now() + 1000;
    const context = factory(entry, { signal: controller.signal, deadline });

    expect(context).toMatchObject({ deadline, config: entry.config });
    expect(context.cache).toBeUndefined();
    expect(() => {
      assertActive(context);
    }).not.toThrow();
    controller.abort();
    expect(() => {
      assertActive(context);
    }).toThrow('cancelled');
  });

  it('offers a cache only when one is wired', () => {
    const clock = createFakeClock();
    const cache = createFakeCache(clock);
    const withCache = createScopedContextFactory({
      clock,
      logger: () => createFakeLogger(),
      scrapers,
      caches: { create: () => cache },
    });
    expect(withCache(entry, { signal: AbortSignal.abort(), deadline: 1 }).cache).toBe(cache);
  });
});
