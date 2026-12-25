import {
  createFakeClock,
  createFakeCache,
  createFakeLogger,
  createFixtureScraper,
} from '@trickster/provider-testing';
import { assertActive } from '@trickster/sdk';
import { createContextFactory, type EnabledProvider, type ScraperFactory } from '@trickster/server';
import { describe, expect, it } from 'vitest';
import { systemClock } from '../src/infrastructure/system-clock.js';
import { sampleProvider } from '../../../tests/support/sample-provider.js';

const provider = sampleProvider();
const entry: EnabledProvider = {
  enabled: true,
  manifest: provider.manifest,
  provider,
  config: {},
};
const scrapers: ScraperFactory = {
  create: (manifest, call) => createFixtureScraper({ manifest, signal: call.signal }),
};
const factory = createContextFactory({
  clock: systemClock,
  logger: () => createFakeLogger(),
  scrapers,
});

describe('context factory', () => {
  it('scopes the deadline and the signal to the call', () => {
    const controller = new AbortController();
    const before = Date.now();
    const context = factory(entry, { signal: controller.signal, timeoutMs: 1000 });

    expect(context.deadline).toBeGreaterThanOrEqual(before + 1000);
    expect(context.cache).toBeUndefined();
    controller.abort();
    expect(() => {
      assertActive(context);
    }).toThrow('cancelled');
  });

  it('aborts when the timeout elapses', async () => {
    const context = factory(entry, { signal: new AbortController().signal, timeoutMs: 5 });
    await new Promise((resolve) => {
      context.signal.addEventListener('abort', resolve);
    });
    expect(() => {
      assertActive(context);
    }).toThrow('deadline');
  });

  it('offers a cache only when one is wired', () => {
    const clock = createFakeClock();
    const cache = createFakeCache(clock);
    const withCache = createContextFactory({
      clock,
      logger: () => createFakeLogger(),
      scrapers,
      caches: { create: () => cache },
    });
    expect(withCache(entry, { signal: AbortSignal.abort(), timeoutMs: 1 }).cache).toBe(cache);
  });
});
