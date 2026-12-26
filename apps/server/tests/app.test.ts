import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFakeClock } from '@trickstarr/provider-testing';
import type { FastifyPluginCallback } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, type Application } from '@trickstarr/server';
import { createFailureThrottle } from '../src/api/failure-throttle.js';
import { API_KEY, captureLogs, ENV, PASSWORD } from '../../../tests/support/env.js';

const routes: FastifyPluginCallback = (api, _options, done) => {
  api.post('/echo', (request) => request.body);
  api.get('/fail', () => {
    throw new Error(`boom ${API_KEY}`);
  });
  done();
};

const open: Application[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((application) => application.stop()));
});

async function start() {
  const logs = captureLogs();
  const clock = createFakeClock();
  const application = await createApplication({
    env: ENV,
    clock,
    routes,
    logDestination: logs.destination,
  });
  open.push(application);
  const get = (url: string, key?: string) =>
    application.app.inject({
      url,
      ...(key === undefined ? {} : { headers: { 'x-api-key': key } }),
    });
  return { application, app: application.app, logs, clock, get };
}

describe('public endpoints', () => {
  it('reports liveness and readiness', async () => {
    const { get } = await start();
    await expect(get('/healthz')).resolves.toMatchObject({ statusCode: 200 });
    const ready = await get('/readyz');
    expect(ready.json()).toEqual({ status: 'ready' });
    expect(ready.headers['cache-control']).toBe('no-store');
    expect(ready.headers['x-content-type-options']).toBe('nosniff');
  });

  it('answers unknown paths with the error shape', async () => {
    const { get } = await start();
    const response = await get('/nothing?apikey=query-secret');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(response.body).not.toContain('query-secret');
  });

  it('rejects malformed URLs without echoing them', async () => {
    const { get } = await start();
    const response = await get('/%zz?apikey=query-secret');
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('query-secret');
  });
});

describe('API key authentication', () => {
  it.each(['/api', '/api/', '/api/v1/providers', '/%61pi/v1/providers', '/api/fail'])(
    'protects %s',
    async (url) => {
      const { get } = await start();
      await expect(get(url)).resolves.toMatchObject({ statusCode: 401 });
    },
  );

  it('accepts only the API key', async () => {
    const { get } = await start();
    await expect(get('/api/v1/providers', PASSWORD)).resolves.toMatchObject({ statusCode: 401 });
    await expect(get('/api/v1/providers', API_KEY)).resolves.toMatchObject({ statusCode: 200 });
    await expect(get('/api/x', API_KEY)).resolves.toMatchObject({ statusCode: 404 });
    await expect(get(`/api/v1/providers?apikey=${API_KEY}`)).resolves.toMatchObject({
      statusCode: 401,
    });
  });

  it('throttles repeated wrong keys, then recovers', async () => {
    const { get, clock } = await start();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(get('/api/x', 'wrong')).resolves.toMatchObject({ statusCode: 401 });
    }
    const blocked = await get('/api/x', API_KEY);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    await expect(get('/healthz')).resolves.toMatchObject({ statusCode: 200 });

    clock.advance(60_000);
    await expect(get('/api/x', API_KEY)).resolves.toMatchObject({ statusCode: 404 });
  });

  it('does not count requests without a key', async () => {
    const { get } = await start();
    for (let attempt = 0; attempt < 20; attempt += 1) await get('/api/x');
    await expect(get('/api/x', API_KEY)).resolves.toMatchObject({ statusCode: 404 });
  });
});

describe('errors and logs', () => {
  const headers = { 'x-api-key': API_KEY, 'content-type': 'application/json' };

  it.each([
    ['invalid JSON', '{', headers, 400, 'BAD_REQUEST'],
    ['an oversized body', `"${'x'.repeat(70_000)}"`, headers, 413, 'PAYLOAD_TOO_LARGE'],
    [
      'an unknown media type',
      'x',
      { ...headers, 'content-type': 'application/xml' },
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
  ])('rejects %s', async (_name, payload, requestHeaders, status, code) => {
    const { app } = await start();
    const response = await app.inject({
      method: 'POST',
      url: '/api/echo',
      headers: requestHeaders,
      payload,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code } });
  });

  it('hides internal errors and never logs secrets or queries', async () => {
    const { get, logs } = await start();
    const response = await get(`/api/fail?apikey=query-secret`, API_KEY);

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      error: { code: 'INTERNAL', message: 'Internal error' },
    });
    await get('/x?apikey=query-secret', 'header-secret');
    expect(logs.text()).toContain('request completed');
    for (const secret of [API_KEY, PASSWORD, 'query-secret', 'header-secret']) {
      expect(logs.text()).not.toContain(secret);
    }
  });
});

describe('lifecycle', () => {
  it('listens, then stops accepting connections', async () => {
    const { application } = await start();
    const address = await application.start();
    await expect(fetch(`${address}/readyz`)).resolves.toMatchObject({ status: 200 });

    await application.stop();
    await expect(fetch(`${address}/readyz`)).rejects.toThrow();
  });

  // Browsers open such connections in advance, and keep those with an answer.
  it('answers what was asked, and then waits for no open connection', async () => {
    let asked = (): void => undefined;
    const isAsked = new Promise<void>((resolve) => (asked = resolve));
    const application = await createApplication({
      env: ENV,
      logDestination: captureLogs().destination,
      routes: (api, _options, done) => {
        api.get('/slow', async () => {
          asked();
          await sleep(200);
          return { ok: true };
        });
        done();
      },
    });
    const address = await application.start();
    const unused = connect(Number(new URL(address).port), '127.0.0.1');
    const isEnded = new Promise((resolve) => unused.once('close', resolve));
    unused.on('error', () => undefined);
    await new Promise((resolve) => unused.once('connect', resolve));
    const answer = fetch(`${address}/api/slow`, { headers: { 'x-api-key': API_KEY } });
    await isAsked;
    await application.stop();
    await isEnded;
    await expect((await answer).json()).resolves.toEqual({ ok: true });
  });

  it('is not ready while closing', async () => {
    const logs = captureLogs();
    let observed: unknown;
    const application = await createApplication({
      env: ENV,
      logDestination: logs.destination,
      routes: (api, _options, done) => {
        api.get('/slow', async () => {
          const stopping = application.stop();
          const response = await application.app.inject('/readyz').catch(() => undefined);
          observed = response?.statusCode;
          void stopping;
          return {};
        });
        done();
      },
    });
    const address = await application.start();
    await fetch(`${address}/api/slow`, { headers: { 'x-api-key': API_KEY } });
    expect(observed).toBe(503);
  });
});

describe('failure throttle', () => {
  it('evicts the oldest client when full', () => {
    const clock = createFakeClock();
    const throttle = createFailureThrottle(clock, {
      maxFailures: 1,
      windowMs: 1000,
      maxClients: 2,
    });
    for (const client of ['a', 'b', 'c']) throttle.recordFailure(client);
    expect(throttle.retryAfter('a')).toBe(0);
    expect(throttle.retryAfter('b')).toBe(1);
    expect(throttle.retryAfter('c')).toBe(1);
  });
});
