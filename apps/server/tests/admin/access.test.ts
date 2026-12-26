import { createFakeClock } from '@trickstarr/provider-testing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { basic, KEY, type ApiOptions } from '../support/api.js';
import { codeOf, createAdminHarness, CSRF, GZIP } from '../support/admin.js';
import { pluginArchive } from '../support/archive.js';
import { login, signedIn } from '../support/ui.js';

const harness = createAdminHarness();
const { start } = harness;
afterEach(() => harness.reset());
afterAll(() => {
  harness.remove();
});

/** Every change there is. None gets as far as its body here. */
const CHANGES = [
  ['POST', '/plugin-previews'],
  ['POST', '/plugin-previews/upload'],
  ['POST', '/plugin-installations'],
  ['POST', '/plugin-installations/upload'],
  ['POST', '/plugins/sample/enable'],
  ['POST', '/plugins/sample/disable'],
  ['POST', '/plugins/sample/update'],
  ['POST', '/plugins/sample/rollback'],
  ['DELETE', '/plugins/sample/versions/1.0.0'],
  ['DELETE', '/plugins/sample'],
] as const;
const OPERATIONS = [['GET', '/plugins'], ['GET', '/plugins/sample'], ...CHANGES] as const;

describe('every operation', () => {
  it('at /admin/v1 takes the password, and neither the API key nor a session', async () => {
    const { app, install, state } = await start();
    await install(pluginArchive());
    const before = await state();
    const { write } = await signedIn(app);
    for (const [method, path] of OPERATIONS) {
      for (const headers of [
        {},
        KEY,
        basic(API_KEY),
        basic('wrong'),
        write,
        { ...KEY, authorization: `Bearer ${API_KEY}` },
      ].slice(0, method === 'GET' ? 6 : 3)) {
        const response = await app.inject({
          method,
          url: `/admin/v1${path}`,
          headers: { ...headers, ...CSRF },
        });
        // Wrong passwords are counted, so later ones may be told to wait. None gets in.
        expect([401, 429], `${method} ${path}`).toContain(response.statusCode);
      }
    }
    // Asked with a password that is not throttled, from another address of the same operator.
    const other = await app.inject({
      url: '/admin/v1/plugins',
      headers: basic(),
      remoteAddress: '192.0.2.7',
    });
    expect(other.json()).toEqual(before);
  });

  it('at /ui/api takes a session, and neither the API key nor the password itself', async () => {
    const { app, install, state } = await start();
    await install(pluginArchive());
    const before = await state();
    for (const [method, path] of OPERATIONS) {
      for (const headers of [{}, KEY, basic(), { ...KEY, ...basic(), ...CSRF }]) {
        const response = await app.inject({ method, url: `/ui/api${path}`, headers });
        expect(response.statusCode, `${method} ${path}`).toBe(401);
        expect(response.headers['www-authenticate']).toBeUndefined();
      }
    }
    expect(await state()).toEqual(before);
  });

  it('is not reachable with the API key anywhere', async () => {
    const { app } = await start();
    for (const [method, path] of OPERATIONS) {
      for (const root of ['/api', '/api/v1', '/ui/api/v1']) {
        const response = await app.inject({ method, url: `${root}${path}`, headers: KEY });
        expect([401, 404]).toContain(response.statusCode);
      }
    }
  });
});

describe('changes that another site could cause', () => {
  it('are refused with a password alone, because browsers repeat it on their own', async () => {
    const { app, state } = await start();
    const before = await state();
    for (const [method, path] of CHANGES) {
      for (const headers of [
        {},
        { 'x-trickstarr-csrf': '' },
        { 'x-trickstarr-csrf': '0' },
        { ...CSRF, 'sec-fetch-site': 'cross-site' },
        { ...CSRF, 'sec-fetch-site': 'same-site' },
      ]) {
        const response = await app.inject({
          method,
          url: `/admin/v1${path}`,
          headers: { ...basic(), ...headers },
        });
        expect([response.statusCode, codeOf(response)]).toEqual([403, 'FORBIDDEN']);
      }
    }
    expect(await state()).toEqual(before);
  });

  it('are refused with a session but without its token', async () => {
    const { app } = await start();
    const { read } = await signedIn(app);
    const other = await signedIn(app);
    for (const [method, path] of CHANGES) {
      for (const headers of [
        read,
        { ...read, ...CSRF },
        { ...read, 'x-csrf-token': other.write['x-csrf-token'] },
      ]) {
        const response = await app.inject({ method, url: `/ui/api${path}`, headers });
        expect([response.statusCode, codeOf(response)]).toEqual([403, 'FORBIDDEN']);
      }
    }
  });

  it('cannot be prepared: no other origin is ever allowed', async () => {
    const { app } = await start();
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/admin/v1/plugins/sample/enable',
      headers: {
        origin: 'https://other.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-trickstarr-csrf',
      },
    });
    expect(response.statusCode).toBe(401);
    expect(
      Object.keys(response.headers).filter((name) => name.startsWith('access-control')),
    ).toEqual([]);
  });
});

describe('a session', () => {
  it('that has expired or ended changes nothing any more', async () => {
    const clock = createFakeClock();
    const { app } = await start({ clock });
    const enable = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/ui/api/plugins/sample/enable', headers });

    const expired = await signedIn(app);
    expect((await enable(expired.write)).statusCode).toBe(404);
    clock.advance(2 * 60 * 60_000);
    expect((await enable(expired.write)).statusCode).toBe(401);

    const ended = await signedIn(app);
    await app.inject({ method: 'DELETE', url: '/ui/api/session', headers: ended.write });
    expect((await enable(ended.write)).statusCode).toBe(401);
  });
});

describe('operator access without TLS', () => {
  const PROXY = '127.0.0.1';
  const strict = (env: ApiOptions['env'] = {}) =>
    start({ env: { TRICKSTARR_ALLOW_INSECURE_HTTP: undefined, ...env } });
  const https = { 'x-forwarded-proto': 'https' };
  const PLACES = ['/docs', '/openapi.json', '/admin', '/admin/v1/plugins', '/ui/api/session'];

  it('is refused by default, before a password is asked for or looked at', async () => {
    const { get, app, logs } = await strict();
    for (const url of PLACES) {
      for (const headers of [{}, basic(), basic('wrong'), { ...basic(), ...https }]) {
        const response = await get(url, headers);
        expect([response.statusCode, codeOf(response)], url).toEqual([403, 'TLS_REQUIRED']);
        // Otherwise a browser would ask for the password, and send it.
        expect(response.headers['www-authenticate']).toBeUndefined();
      }
    }
    const signIn = await login(app);
    expect(signIn.statusCode).toBe(403);
    expect(signIn.headers['set-cookie']).toBeUndefined();
    // Nothing was guessed, so nothing is counted either, and the API does not depend on it.
    expect((await get('/api/v1/providers')).statusCode).toBe(200);
    expect((await get('/healthz')).statusCode).toBe(200);
    expect(logs.text()).not.toContain(PASSWORD);
  });

  it('is not hidden by headers of somebody who is not a trusted proxy', async () => {
    const { get } = await strict({ TRICKSTARR_TRUSTED_PROXIES: '10.0.0.1' });
    for (const headers of [https, { ...https, 'x-forwarded-for': '10.0.0.1' }]) {
      expect((await get('/admin/v1/plugins', { ...basic(), ...headers })).statusCode).toBe(403);
    }
  });

  it('is told by a trusted proxy, which has the last word', async () => {
    const { get } = await strict({ TRICKSTARR_TRUSTED_PROXIES: PROXY });
    const status = async (proto?: string) =>
      (
        await get('/admin/v1/plugins', {
          ...basic(),
          ...(proto === undefined ? {} : { 'x-forwarded-proto': proto }),
        })
      ).statusCode;
    expect(await status('https')).toBe(200);
    expect(await status('HTTPS')).toBe(200);
    expect(await status('http')).toBe(403);
    // A proxy that does not say so might speak plain HTTP to the client.
    expect(await status()).toBe(403);
    expect(await status('')).toBe(403);
    // What a client writes itself is left of what the proxy adds.
    expect(await status('https, http')).toBe(403);
    expect(await status('http, https')).toBe(200);
  });

  it('gives sessions whose cookie never travels without it', async () => {
    const { app } = await strict({
      TRICKSTARR_TRUSTED_PROXIES: PROXY,
      TRICKSTARR_PUBLIC_URL: 'http://a.example',
    });
    const response = await login(app, PASSWORD, { ...https, origin: 'null' });
    expect(response.statusCode).toBe(200);
    const cookie = String(response.headers['set-cookie']);
    expect(cookie).toContain('; HttpOnly; SameSite=Strict; Secure');
    const [pair = ''] = cookie.split(';');
    const read = (headers: Record<string, string>) =>
      app.inject({ url: '/ui/api/plugins', headers: { cookie: pair, ...headers } });
    expect((await read(https)).statusCode).toBe(200);
    expect((await read({})).statusCode).toBe(403);
  });

  it('can be allowed explicitly', async () => {
    const { get, app } = await strict({ TRICKSTARR_ALLOW_INSECURE_HTTP: 'true' });
    expect((await get('/admin/v1/plugins', basic())).statusCode).toBe(200);
    expect((await login(app)).statusCode).toBe(200);
  });
});

describe('admission', () => {
  it('counts administration with everything else', async () => {
    const { get, upload } = await start({
      clock: createFakeClock(),
      settings: { api: { requestsPerMinute: 2 } },
    });
    expect((await get('/admin/v1/plugins', basic())).statusCode).toBe(200);
    expect((await get('/api/v1/providers')).statusCode).toBe(200);
    const refused = await upload('/plugin-previews/upload', pluginArchive());
    expect([refused.statusCode, codeOf(refused)]).toEqual([429, 'TOO_MANY_REQUESTS']);
  });

  it('takes nothing but archives as uploads, and nothing but JSON elsewhere', async () => {
    const { send, write } = await start();
    const archive = pluginArchive();
    for (const [path, type] of [
      ['/plugin-previews/upload', 'application/json'],
      ['/plugin-previews/upload', 'text/plain'],
      ['/plugin-previews/upload', 'multipart/form-data; boundary=x'],
      ['/plugin-previews', GZIP['content-type']],
    ] as const) {
      const response = await send('POST', path, archive, { ...write, 'content-type': type });
      expect([response.statusCode, codeOf(response)]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
    }
    expect((await send('POST', '/plugin-previews/upload')).statusCode).toBe(400);
  });
});
