import {
  createFakeCache,
  createFakeClock,
  createFakeContext,
  createFakeLogger,
  createFixtureScraper,
  validateConfig,
} from '@trickstarr/provider-testing';
import { ProviderError } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { SAMPLE_HOST, sampleManifest } from '../../../tests/support/sample-provider.js';

const manifest = sampleManifest();
const request = { host: SAMPLE_HOST, path: '/a' };

describe('fakes', () => {
  it('expires cache entries against the fake clock', async () => {
    const clock = createFakeClock(0);
    const cache = createFakeCache(clock);
    await cache.set('a', 1, 10);
    await expect(cache.get('a')).resolves.toBe(1);
    clock.advance(10_000);
    await expect(cache.get('a')).resolves.toBeUndefined();
    await cache.set('b', 2, 10);
    await cache.delete('b');
    await expect(cache.get('b')).resolves.toBeUndefined();
  });

  it('records log entries', () => {
    const logger = createFakeLogger();
    logger.debug('d');
    logger.info('i', { a: 1 });
    logger.warn('w');
    logger.error('e');
    expect(logger.entries.map((entry) => entry.level)).toEqual(['debug', 'info', 'warn', 'error']);
  });
});

describe('fixture scraper', () => {
  it('serves matching routes over both transports', async () => {
    const scraper = createFixtureScraper({
      manifest: {
        ...manifest,
        capabilities: { ...manifest.capabilities, transports: ['http', 'browser'] },
      },
      routes: [
        { path: '/a', query: { q: '1' }, body: 'one' },
        { path: '/a', body: new Uint8Array([50]), status: 201, headers: { x: 'y' } },
        { path: '/a', transport: 'browser', body: '<html></html>' },
        { path: '/bytes', transport: 'browser', body: new Uint8Array([51]) },
        { path: '/empty' },
        { path: '/empty', transport: 'browser' },
      ],
    });

    const first = await scraper.fetch({ ...request, query: { q: '1' } });
    expect(new TextDecoder().decode(first.body)).toBe('one');
    await expect(scraper.fetch(request)).resolves.toMatchObject({
      status: 201,
      headers: { x: 'y' },
    });
    await expect(scraper.render(request)).resolves.toEqual({ status: 200, html: '<html></html>' });
    await expect(scraper.render({ ...request, path: '/bytes' })).resolves.toMatchObject({
      html: '3',
    });
    await expect(scraper.fetch({ ...request, path: '/empty' })).resolves.toMatchObject({
      status: 200,
    });
    await expect(scraper.render({ ...request, path: '/empty' })).resolves.toMatchObject({
      html: '',
    });
    expect(scraper.requests).toHaveLength(6);
  });

  it('enforces hosts, transports and paths', async () => {
    const scraper = createFixtureScraper({ manifest });
    await expect(scraper.fetch({ ...request, host: 'evil.example' })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(scraper.fetch({ ...request, path: '//evil.example' })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(scraper.render(request)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(scraper.requests).toHaveLength(0);
  });

  it('fails loudly without a fixture and replays scripted errors', async () => {
    const scraper = createFixtureScraper({
      manifest,
      routes: [{ path: '/limited', error: new ProviderError('RATE_LIMITED', 'x') }],
    });
    await expect(scraper.fetch(request)).rejects.toThrow('No fixture for http');
    await expect(scraper.fetch({ ...request, path: '/limited' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
  });

  it('cancels pending requests', async () => {
    const controller = new AbortController();
    const scraper = createFixtureScraper({ manifest, hang: true, signal: controller.signal });
    const pending = scraper.fetch(request);
    await scraper.firstRequest;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('configuration', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { size: { type: 'integer', minimum: 1, default: 5 } },
  };

  it('applies defaults without mutating the input', () => {
    const input = {};
    expect(validateConfig(schema, input)).toEqual({ ok: true, value: { size: 5 } });
    expect(input).toEqual({});
  });

  it.each([{ size: 0 }, { other: 1 }, { size: () => 1 }])('rejects %j', (config) => {
    expect(validateConfig(schema, config).ok).toBe(false);
  });

  it('reports a schema that cannot be compiled', () => {
    expect(validateConfig({ type: 'object', requried: ['a'] }, {})).toMatchObject({ ok: false });
  });

  it('refuses a context with invalid configuration', () => {
    expect(() => createFakeContext({ manifest, config: { unexpected: true } })).toThrow(
      'Invalid test configuration',
    );
  });
});

describe('fixture scraper methods and statuses', () => {
  const posting = {
    ...manifest,
    capabilities: { ...manifest.capabilities, httpMethods: ['GET', 'POST'] as const },
  };

  it('matches routes on the method and the body', async () => {
    const body = { type: 'form', fields: { q: 'reel' } } as const;
    const scraper = createFixtureScraper({
      manifest: posting,
      routes: [
        { path: '/a', method: 'POST', requestBody: body, body: 'form' },
        { path: '/a', method: 'POST', body: 'other' },
        { path: '/a', body: 'get' },
      ],
    });
    const read = async (extra: object) =>
      new TextDecoder().decode((await scraper.fetch({ ...request, ...extra })).body);

    await expect(read({ method: 'POST', body })).resolves.toBe('form');
    await expect(read({ method: 'POST' })).resolves.toBe('other');
    await expect(read({})).resolves.toBe('get');
    expect(scraper.requests[0]).toMatchObject({ method: 'POST', body, transport: 'http' });
  });

  it('refuses a method the manifest does not declare', async () => {
    const scraper = createFixtureScraper({ manifest });
    await expect(scraper.fetch({ ...request, method: 'POST' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(scraper.requests).toHaveLength(0);
  });

  it.each([
    [401, 'ACCESS_DENIED'],
    [403, 'ACCESS_DENIED'],
    [429, 'RATE_LIMITED'],
    [451, 'ACCESS_DENIED'],
    [500, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
  ])('rejects a %i as the runtime does', async (status, code) => {
    const scraper = createFixtureScraper({ manifest, routes: [{ path: '/a', status }] });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ code });
  });

  it.each([
    [{ status: 403, headers: { 'cf-mitigated': 'challenge' } }, 'CHALLENGE_REQUIRED'],
    [{ status: 429, body: '<div class="g-recaptcha">' }, 'CHALLENGE_REQUIRED'],
    [{ status: 200, body: '<title>Just a moment...</title>cf_chl_opt' }, 'CHALLENGE_REQUIRED'],
  ])('reports a challenge before anything else: %o', async (response, code) => {
    const scraper = createFixtureScraper({ manifest, routes: [{ path: '/a', ...response }] });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ code });
  });

  it.each([
    ['60', 60_000],
    ['Thu, 01 Jan 1970 00:01:30 GMT', 90_000],
  ])('keeps the wait of Retry-After %s', async (value, retryAfterMs) => {
    const scraper = createFixtureScraper({
      manifest,
      clock: createFakeClock(0),
      routes: [{ path: '/a', status: 429, headers: { 'retry-after': value } }],
    });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ retry: { retryAfterMs } });
  });
});
