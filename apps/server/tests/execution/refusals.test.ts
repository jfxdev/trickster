import { createFixtureScraper } from '@trickstarr/provider-testing';
import { ProviderError, type ProviderErrorCode } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { createRefusalLog, noticeRefusals } from '../../src/application/execution/refusals.js';
import { SAMPLE_HOST, sampleManifest } from '../../../../tests/support/sample-provider.js';

const manifest = sampleManifest({
  capabilities: { transports: ['http', 'browser'], pagination: { mode: 'none' }, searchFields: [] },
});
const REQUEST = { host: SAMPLE_HOST, path: '/search' };

function start(failWith?: ProviderError) {
  const refusals = createRefusalLog();
  const scrapers = noticeRefusals(
    {
      create: (declared) =>
        createFixtureScraper({
          manifest: declared,
          routes: [REQUEST, { ...REQUEST, transport: 'browser' }],
          ...(failWith === undefined ? {} : { failWith }),
        }),
    },
    refusals,
  );
  const signal = new AbortController().signal;
  return { refusals, scraper: scrapers.create(manifest, { signal, deadline: Date.now() + 1000 }) };
}

it('counts the refusals of every source separately', () => {
  const log = createRefusalLog();
  for (const id of ['a', 'a', 'b']) log.record(id);
  expect(['a', 'b', 'c'].map((id) => log.count(id))).toEqual([2, 1, 0]);
});

describe('a refused request', () => {
  it.each(['fetch', 'render'] as const)(
    'of a %s is counted, whatever the provider makes of it',
    async (method) => {
      for (const code of ['ACCESS_DENIED', 'CHALLENGE_REQUIRED'] as const) {
        const error = new ProviderError(code, 'No');
        const { refusals, scraper } = start(error);
        await expect(scraper[method](REQUEST)).rejects.toBe(error);
        expect(refusals.count('sample')).toBe(1);
      }
    },
  );

  it('is not confused with an answer or another failure', async () => {
    const answered = start();
    expect(await answered.scraper.fetch(REQUEST)).toMatchObject({ status: 200 });
    expect(await answered.scraper.render(REQUEST)).toMatchObject({ status: 200 });
    expect(answered.refusals.count('sample')).toBe(0);
    const others: ProviderErrorCode[] = ['UNAVAILABLE', 'RATE_LIMITED', 'TIMEOUT', 'CANCELLED'];
    for (const error of others.map((code) => new ProviderError(code, 'x'))) {
      const { refusals, scraper } = start(error);
      await expect(scraper.fetch(REQUEST)).rejects.toBe(error);
      expect(refusals.count('sample')).toBe(0);
    }
  });
});
