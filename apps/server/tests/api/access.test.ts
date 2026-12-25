import { createFakeClock } from '@trickster/provider-testing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { createAdmissionControl } from '../../src/application/admission/admission.js';
import { basic, createApiHarness, KEY, PUBLIC_URL } from '../support/api.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

const REST = '/api/v1/providers';
const CAPS = '/torznab/api?t=caps';

describe('two credentials', () => {
  it.each([
    ['REST', REST],
    ['Torznab', CAPS],
  ])('%s accepts the API key and never the password', async (_name, url) => {
    const { get } = await start();
    expect((await get(url)).statusCode).toBe(200);
    for (const headers of [{}, { 'x-api-key': PASSWORD }, basic(), basic(API_KEY)]) {
      const response = await get(url, headers);
      expect(response.statusCode).toBe(401);
      // A browser must not ask for a password that would not help.
      expect(response.headers['www-authenticate']).toBeUndefined();
    }
  });

  it.each(['/docs', '/docs/json', '/openapi.json', '/admin', '/admin/x', '/%61dmin/x'])(
    '%s accepts the password and never the API key',
    async (url) => {
      const { get } = await start();
      expect([200, 404]).toContain((await get(url, basic())).statusCode);
      for (const headers of [
        {},
        KEY,
        basic(API_KEY),
        basic(PASSWORD, 'root'),
        basic(PASSWORD, 'Admin'),
        { authorization: `Bearer ${PASSWORD}` },
        { authorization: 'Basic ???' },
        { authorization: `Basic ${Buffer.from(PASSWORD).toString('base64')}` },
      ]) {
        const response = await get(url, headers);
        expect(response.statusCode).toBe(401);
        expect(response.headers['www-authenticate']).toBe(
          'Basic realm="Trickster", charset="UTF-8"',
        );
      }
    },
  );

  it('takes the API key from the query for Torznab only', async () => {
    const { get, logs } = await start();
    expect((await get(`${CAPS}&apikey=${API_KEY}`, {})).statusCode).toBe(200);
    expect((await get(`${REST}?apikey=${API_KEY}`, {})).statusCode).toBe(401);
    expect((await get(`${CAPS}&apikey=${PASSWORD}`, {})).statusCode).toBe(401);
    expect((await get(`${CAPS}&apikey=${API_KEY}&apikey=x`, {})).statusCode).toBe(401);
    // The header decides if there are both.
    const both = await get(`${CAPS}&apikey=${API_KEY}`, { 'x-api-key': 'wrong' });
    expect(both.statusCode).toBe(401);
    for (const secret of [API_KEY, PASSWORD]) expect(logs.text()).not.toContain(secret);
  });

  it('accepts a password with colons', async () => {
    const password = 'three cats: two dogs: one bird';
    const { get } = await start({ env: { TRICKSTER_PASSWORD: password } });
    expect((await get('/openapi.json', basic(password))).statusCode).toBe(200);
  });

  it('keeps administration for the operator, and says nothing about what exists there', async () => {
    const { get } = await start({
      adminRoutes: (admin, _options, done) => {
        admin.get('/plugins', () => ({ plugins: [] }));
        done();
      },
    });
    expect((await get('/admin/plugins', basic())).json()).toEqual({ plugins: [] });
    const [known, unknown] = [await get('/admin/plugins'), await get('/admin/nothing')];
    expect([known.statusCode, unknown.statusCode]).toEqual([401, 401]);
    expect((await get('/api/plugins')).statusCode).toBe(404);
    // Nobody has described it, so it is not in the public document.
    expect((await get('/openapi.json', basic())).body).not.toContain('plugins');
  });
});

describe('throttling of failed attempts', () => {
  const attempts = async (times: number, attempt: () => Promise<unknown>) => {
    for (let count = 0; count < times; count += 1) await attempt();
  };

  it('counts the two credentials apart, but REST and Torznab together', async () => {
    const { get } = await start({ clock: createFakeClock() });
    await attempts(10, () => get('/docs', basic('wrong')));
    const blocked = await get('/docs', basic());
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    expect((await get(REST)).statusCode).toBe(200);

    await attempts(5, () => get(REST, { 'x-api-key': 'wrong' }));
    await attempts(5, () => get(`${CAPS}&apikey=wrong`, {}));
    expect((await get(REST)).statusCode).toBe(429);
    const torznab = await get(CAPS);
    expect(torznab.statusCode).toBe(429);
    expect(torznab.headers['retry-after']).toBe('60');
    expect(torznab.body).toContain('<error code="500"');
  });

  const from = (forwarded: string, key = API_KEY) => ({
    'x-api-key': key,
    'x-forwarded-for': forwarded,
  });

  it('ignores forwarded addresses unless they come from a trusted proxy', async () => {
    const { get } = await start({ clock: createFakeClock() });
    let last = 1;
    await attempts(10, () => get(REST, from(`203.0.113.${String((last += 1))}`, 'wrong')));
    expect((await get(REST, from('198.51.100.1'))).statusCode).toBe(429);
  });

  it('tells clients apart behind a trusted proxy, and believes only what that has added', async () => {
    // Injected requests come from 127.0.0.1.
    const { get } = await start({
      clock: createFakeClock(),
      env: { TRICKSTER_TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/8' },
    });
    let last = 1;
    // Whatever a client writes itself is left of the address the proxy has seen.
    await attempts(10, () =>
      get(REST, from(`203.0.113.${String((last += 1))}, 198.51.100.1, 10.1.1.1`, 'wrong')),
    );
    expect((await get(REST, from('198.51.100.1'))).statusCode).toBe(429);
    expect((await get(REST, from('198.51.100.2'))).statusCode).toBe(200);
  });
});

describe('addresses in responses', () => {
  const hostile = {
    ...KEY,
    host: 'evil.example',
    'x-forwarded-host': 'evil.example',
    'x-forwarded-proto': 'gopher',
    'x-forwarded-prefix': '/evil',
    forwarded: 'host=evil.example',
  };

  it('come from the configuration, whatever a request or a trusted proxy says', async () => {
    const { get } = await start({
      sources: [{ id: 'one', find: () => ({ items: [fakeRelease('one:1')] }) }],
      env: { TRICKSTER_TRUSTED_PROXIES: '127.0.0.1' },
    });
    const feed = await get('/torznab/api?t=search&q=reel', hostile);
    expect(feed.body).toContain(`<link>${PUBLIC_URL}/torznab/download?`);
    const document = await get('/openapi.json', { ...hostile, ...basic() });
    expect(document.json()).toMatchObject({ servers: [{ url: '/base' }] });
    for (const { body, headers } of [
      feed,
      document,
      await get('/docs', { ...hostile, ...basic() }),
    ])
      expect(body + JSON.stringify(headers)).not.toContain('evil');
  });

  it('are not guessed when nobody has said how to reach the service', async () => {
    const { get } = await start({
      sources: [{ id: 'one' }],
      env: { TRICKSTER_PUBLIC_URL: undefined },
    });
    const response = await get('/torznab/api?t=search&q=reel', hostile);
    expect(response.statusCode).toBe(503);
    expect(response.body).toContain('TRICKSTER_PUBLIC_URL');
    expect(response.body).not.toContain('evil');
    expect((await get(CAPS)).statusCode).toBe(200);
  });

  it.each([
    ['127.0.0.1', 'http://127.0.0.1:8080'],
    ['::1', 'http://[::1]:8080'],
  ])('follow from the address it listens on when that is certain: %s', async (host, url) => {
    const { get } = await start({
      sources: [{ id: 'one', find: () => ({ items: [fakeRelease('one:1')] }) }],
      env: { TRICKSTER_PUBLIC_URL: undefined, TRICKSTER_HOST: host, TRICKSTER_PORT: '8080' },
    });
    expect((await get('/torznab/api?t=search&q=reel')).body).toContain(`${url}/torznab/download?`);
  });
});

describe('admission', () => {
  it('limits the rate of requests, but not of probes', async () => {
    const clock = createFakeClock();
    const { get } = await start({ clock, settings: { api: { requestsPerMinute: 2 } } });
    expect((await get(REST)).statusCode).toBe(200);
    expect((await get(CAPS)).statusCode).toBe(200);
    const refused = await get(REST);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('30');
    expect(refused.json()).toMatchObject({ error: { code: 'TOO_MANY_REQUESTS' } });
    expect((await get(CAPS)).body).toContain('<error code="500"');
    expect((await get('/healthz')).statusCode).toBe(200);
    clock.advance(30_000);
    expect((await get(REST)).statusCode).toBe(200);
  });

  it('admits requests although the clock goes on while it decides', () => {
    let now = 0;
    const control = createAdmissionControl(
      { now: () => (now += 1) },
      { maxConcurrentRequests: 10, requestsPerMinute: 60 },
    );
    expect(control.admit()).toMatchObject({ admitted: true });
  });

  it('gives a place back only once it is released', () => {
    const control = createAdmissionControl(createFakeClock(), {
      maxConcurrentRequests: 1,
      requestsPerMinute: 60,
    });
    const first = control.admit();
    expect(control.admit()).toMatchObject({ admitted: false, reason: 'overload' });
    if (first.admitted) first.release();
    expect(control.admit()).toMatchObject({ admitted: true });
  });
});
