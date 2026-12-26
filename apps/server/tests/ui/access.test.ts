import { createFakeClock } from '@trickstarr/provider-testing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { PASSWORD } from '../../../../tests/support/env.js';
import type { ApiErrorBody } from '../../src/contract.js';
import { basic, createApiHarness, KEY } from '../support/api.js';
import { login, signedIn, uiDirectory } from '../support/ui.js';

const harness = createApiHarness();
const files = uiDirectory();
const start = (options: Parameters<typeof harness.start>[0] = {}) =>
  harness.start({ uiDirectory: files.directory, ...options });
afterEach(() => harness.stop());
afterAll(() => {
  harness.remove();
  files.remove();
});

const codeOf = (response: { json: () => unknown }) => (response.json() as ApiErrorBody).error.code;
const NOBODY = { authenticated: false, csrfToken: null, expiresAt: null };
const SEARCH = { query: { category: 'movie', title: 'paper' } };

describe('signing in', () => {
  it('exchanges the password for a session', async () => {
    const { app } = await start({ clock: createFakeClock(Date.UTC(2026, 0, 1)) });
    expect((await app.inject('/ui/api/session')).json()).toEqual(NOBODY);

    const response = await login(app);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      authenticated: true,
      csrfToken: expect.stringMatching(/^[\w-]{43}$/) as string,
      expiresAt: '2026-01-01T12:00:00.000Z',
    });

    const cookie = String(response.headers['set-cookie']);
    const [pair = ''] = cookie.split(';');
    expect(
      (await app.inject({ url: '/ui/api/session', headers: { cookie: pair } })).json(),
    ).toEqual(response.json());
  });

  it('sets a cookie that scripts, other sites and other paths do not get', async () => {
    const { app } = await start();
    const cookie = String((await login(app)).headers['set-cookie']);
    // No `Path`: the browser takes the directory of the endpoint, with whatever a proxy puts before it.
    expect(cookie).toMatch(/^trickstarr_session=[\w-]{43}; HttpOnly; SameSite=Strict; Secure$/);
  });

  it.each([
    ['the public address has TLS', 'https://a.example', undefined, true],
    ['it has none', 'http://a.example', undefined, false],
    ['there is none', '', undefined, false],
    ['the page has TLS', '', 'https://b.example', true],
    ['the page has none', 'https://a.example', 'http://localhost:8080', false],
    ['the origin is hidden', 'https://a.example', 'null', true],
  ])('decides about `Secure` when %s', async (_name, publicUrl, origin, secure) => {
    const { app } = await start({ env: { TRICKSTARR_PUBLIC_URL: publicUrl } });
    const response = await login(app, PASSWORD, origin === undefined ? {} : { origin });
    expect(String(response.headers['set-cookie']).includes('Secure')).toBe(secure);
  });

  it('replaces the session with every sign-in', async () => {
    const { app } = await start();
    const { cookie, read } = await signedIn(app);
    const again = await login(app, PASSWORD, { cookie });
    expect(String(again.headers['set-cookie'])).not.toContain(cookie);
    expect((await app.inject({ url: '/ui/api/status', headers: read })).statusCode).toBe(401);
  });

  it('refuses a wrong password without a cookie', async () => {
    const { app, logs } = await start();
    const response = await login(app, 'wrong password');
    expect(response.statusCode).toBe(401);
    expect(codeOf(response)).toBe('UNAUTHORIZED');
    expect(response.headers['set-cookie']).toBeUndefined();
    // Otherwise the browser would open its own dialog.
    expect(response.headers['www-authenticate']).toBeUndefined();
    expect(logs.text()).not.toContain('wrong password');
  });

  it('counts wrong passwords together with those of the documentation', async () => {
    const clock = createFakeClock();
    const { app, get } = await start({ clock });
    const wrong = basic('wrong password');
    let attempts = 0;
    while ((await login(app, 'wrong password')).statusCode === 401 && attempts < 100) {
      await get('/docs/', wrong);
      attempts += 1;
    }
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThan(100);

    // The right password must wait, too: it would tell that the guess was right.
    const blocked = await login(app);
    expect(blocked.statusCode).toBe(429);
    expect(codeOf(blocked)).toBe('TOO_MANY_REQUESTS');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await get('/docs/', basic())).statusCode).toBe(429);
    // The API has a secret and a count of its own.
    expect((await get('/api/v1/providers')).statusCode).toBe(200);

    clock.advance(Number(blocked.headers['retry-after']) * 1000);
    expect((await login(app)).statusCode).toBe(200);
  });

  it.each([
    ['a form', 'application/x-www-form-urlencoded', `password=${PASSWORD}`],
    ['plain text', 'text/plain', JSON.stringify({ password: PASSWORD })],
  ])(
    'does not take the password from %s, which other sites could send',
    async (_name, type, payload) => {
      const { app } = await start();
      const headers = { 'content-type': type };
      const response = await app.inject({
        method: 'POST',
        url: '/ui/api/session',
        payload,
        headers,
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.headers['set-cookie']).toBeUndefined();
    },
  );

  it('bounds what it reads from strangers', async () => {
    const { app } = await start();
    expect((await login(app, 'x'.repeat(257))).statusCode).toBe(400);
    expect((await login(app, 'x'.repeat(5000))).statusCode).toBe(413);
  });
});

describe('signing out', () => {
  it('ends the session and removes the cookie', async () => {
    const { app } = await start();
    const { read, write } = await signedIn(app);
    const response = await app.inject({
      method: 'DELETE',
      url: '/ui/api/session',
      headers: write,
    });
    expect(response.statusCode).toBe(204);
    expect(response.headers['set-cookie']).toBe(
      'trickstarr_session=; HttpOnly; SameSite=Strict; Secure; Max-Age=0',
    );
    expect((await app.inject({ url: '/ui/api/session', headers: read })).json()).toEqual(NOBODY);
    expect((await app.inject({ url: '/ui/api/status', headers: read })).statusCode).toBe(401);
  });

  it('happens by itself after two hours without use', async () => {
    const clock = createFakeClock();
    const { app } = await start({ clock });
    const { read } = await signedIn(app);
    clock.advance(2 * 60 * 60_000 - 1);
    expect((await app.inject({ url: '/ui/api/status', headers: read })).statusCode).toBe(200);
    clock.advance(2 * 60 * 60_000);
    expect((await app.inject({ url: '/ui/api/status', headers: read })).statusCode).toBe(401);
  });
});

describe('access to the operator API', () => {
  const READS = ['/ui/api/status', '/ui/api/plugins', '/ui/api/v1/providers'];

  it.each(READS)('requires a session for %s', async (url) => {
    const { app } = await start();
    const { read } = await signedIn(app);
    for (const headers of [
      {},
      KEY,
      basic(),
      { cookie: `trickstarr_session=${'A'.repeat(43)}` },
      { cookie: 'trickstarr_session=short' },
      { cookie: `other=1; x${read.cookie}` },
    ]) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(401);
      expect(codeOf(response)).toBe('UNAUTHORIZED');
      expect(response.headers['www-authenticate']).toBeUndefined();
    }
    expect((await app.inject({ url, headers: read })).statusCode).toBe(200);
    const several = { cookie: `other=1; ${read.cookie}; more=2` };
    expect((await app.inject({ url, headers: several })).statusCode).toBe(200);
  });

  it('tells strangers nothing about which paths exist', async () => {
    const { app } = await start();
    expect((await app.inject('/ui/api/unknown')).statusCode).toBe(401);
    expect((await app.inject('/ui/api/')).statusCode).toBe(401);
  });

  it('requires the CSRF token for everything but reads', async () => {
    const { app } = await start({ sources: [{ id: 'one' }] });
    const { read, write } = await signedIn(app);
    const other = await signedIn(app);
    const search = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/ui/api/v1/search', payload: SEARCH, headers });
    const foreign = { ...read, 'x-csrf-token': other.write['x-csrf-token'] };
    for (const headers of [read, { ...read, 'x-csrf-token': '' }, foreign]) {
      const response = await search(headers);
      expect(response.statusCode).toBe(403);
      expect(codeOf(response)).toBe('FORBIDDEN');
    }
    expect((await search({ 'x-csrf-token': write['x-csrf-token'] })).statusCode).toBe(401);
    expect((await search(write)).statusCode).toBe(200);

    const signOut = { method: 'DELETE', url: '/ui/api/session' } as const;
    expect((await app.inject({ ...signOut, headers: read })).statusCode).toBe(403);
    // Not even a path that does not exist.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
      const response = await app.inject({ method, url: '/ui/api/unknown', headers: read });
      expect(response.statusCode).toBe(403);
    }
  });

  it.each(['cross-site', 'same-site', 'none'])('refuses requests from %s', async (site) => {
    const { app } = await start();
    const { write } = await signedIn(app);
    const headers = { ...write, 'sec-fetch-site': site };
    for (const response of [
      await app.inject({ url: '/ui/api/status', headers }),
      await app.inject({ url: '/ui/api/session', headers }),
      await login(app, PASSWORD, { 'sec-fetch-site': site }),
    ]) {
      expect(response.statusCode).toBe(403);
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    const same = { ...write, 'sec-fetch-site': 'same-origin' };
    expect((await app.inject({ url: '/ui/api/status', headers: same })).statusCode).toBe(200);
  });

  it('does not let the session in anywhere else', async () => {
    const { app } = await start({
      adminRoutes: (admin, _options, done) => {
        admin.get('/probe', () => 'admin');
        done();
      },
    });
    const { write } = await signedIn(app);
    for (const url of [
      '/api/v1/providers',
      '/admin/probe',
      '/docs/',
      '/openapi.json',
      '/torznab/api?t=caps',
    ]) {
      expect((await app.inject({ url, headers: write })).statusCode, url).toBe(401);
    }
  });

  it('never answers with a secret or lets other sites read', async () => {
    const { app } = await start({ sources: [{ id: 'one' }] });
    const { read } = await signedIn(app);
    for (const url of READS) {
      const response = await app.inject({
        url,
        headers: { ...read, origin: 'https://other.example' },
      });
      expect(response.body).not.toContain(KEY['x-api-key']);
      expect(response.body).not.toContain(PASSWORD);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});
