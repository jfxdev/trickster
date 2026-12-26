import { createFakeClock, createFixtureScraper } from '@trickstarr/provider-testing';
import { describe, expect, it } from 'vitest';
import { failureOf } from '../../apps/server/src/infrastructure/scraper/outcome.js';
import { SAMPLE_HOST, sampleManifest } from '../support/sample-provider.js';

// The toolkit may not import the server, so it repeats how the server reads a response.
const statuses = [200, 302, 401, 403, 404, 429, 451, 500, 503];
const headerSets: Record<string, string>[] = [
  {},
  { 'cf-mitigated': 'challenge' },
  { 'retry-after': '30' },
  { 'retry-after': 'soon' },
  { 'Retry-After': '5' },
  { 'retry-after': '1234567890' },
  { 'retry-after': '2030-01-01' },
  { 'retry-after': 'Thu, 01 Jan 1970 00:01:30 GMT' },
];
const bodies = [
  '',
  '<div class="h-captcha">',
  '<title>Just a moment...</title>',
  '<title>Just a moment...</title><script src="/cdn-cgi/cf-chl-x.js">',
  '<title>Attention Required! | x</title>',
  `${' '.repeat(70_000)}g-recaptcha`,
];

describe('fixture scraper and runtime', () => {
  it('read every response the same way', async () => {
    const clock = createFakeClock(0);
    for (const status of statuses) {
      for (const headers of headerSets) {
        for (const body of bodies) {
          // Names arrive in lower case from a real server.
          const lower = Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
          );
          const real = failureOf({ status, headers: lower, text: () => body }, clock.now());
          const scraper = createFixtureScraper({
            manifest: sampleManifest(),
            clock,
            routes: [{ path: '/a', status, headers, body }],
          });
          const fake = await scraper.fetch({ host: SAMPLE_HOST, path: '/a' }).then(
            () => undefined,
            (error: unknown) => error,
          );
          const label = `${String(status)} ${JSON.stringify(headers)} ${body.slice(0, 40)}`;
          if (real === undefined) expect(fake, label).toBeUndefined();
          else expect(fake, label).toMatchObject({ code: real.code, retry: real.retry });
        }
      }
    }
  });
});
