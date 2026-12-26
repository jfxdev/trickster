import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import type { ScraperRequest } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CDN,
  OTHER,
  PUBLIC_ADDRESS,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
  type Handler,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

let network: FixtureNetwork;
const open: ReturnType<typeof startRuntime>[] = [];

beforeAll(async () => {
  network = await startFixtureNetwork();
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((under) => under.runtime.close(0)));
  network.reset();
});
afterAll(() => network.close());

function start(limits: Parameters<typeof startRuntime>[1] = {}) {
  const under = startRuntime(network, limits);
  open.push(under);
  return under;
}

const text = (body: Uint8Array) => new TextDecoder().decode(body);
const get = (path = '/', extra: Partial<ScraperRequest> = {}): ScraperRequest => ({
  host: SITE,
  path,
  ...extra,
});

describe('HTTP transport', () => {
  it('connects to the checked address on port 443 and returns the response', async () => {
    network.routes.set(
      `${SITE}/search`,
      reply(200, 'found', { 'set-cookie': 'session=1', 'x-kept': 'yes' }),
    );

    const response = await start()
      .scraper()
      .fetch(get('/search', { query: { q: 'a b&c' } }));

    expect(response).toMatchObject({ status: 200, headers: { 'x-kept': 'yes' } });
    expect(response.headers).not.toHaveProperty('set-cookie');
    expect(text(response.body)).toBe('found');
    expect(network.connections).toEqual([{ address: PUBLIC_ADDRESS, port: 443 }]);
    expect(network.received[0]).toMatchObject({ method: 'GET', url: '/search?q=a+b%26c' });
    expect(network.received[0]?.headers).toMatchObject({
      host: SITE,
      'user-agent': 'Trickstarr/0.0.0-dev',
      'accept-encoding': 'gzip, deflate, br',
    });
    expect(network.received[0]?.headers).not.toHaveProperty('cookie');
  });

  it.each([
    ['gzip', gzipSync],
    ['br', brotliCompressSync],
    ['deflate', deflateSync],
  ])('decodes %s', async (encoding, compress) => {
    network.routes.set(
      `${SITE}/`,
      reply(200, compress('packed'), { 'content-encoding': encoding }),
    );
    const response = await start().scraper().fetch(get());
    expect(text(response.body)).toBe('packed');
    expect(response.headers).not.toHaveProperty('content-encoding');
  });

  it('passes on statuses that are not failures of the source', async () => {
    network.routes.set(`${SITE}/gone`, reply(404, 'missing'));
    network.routes.set(`${SITE}/none`, reply(204, '', { 'content-encoding': 'gzip' }));
    const scraper = start().scraper();
    await expect(scraper.fetch(get('/gone'))).resolves.toMatchObject({ status: 404 });
    await expect(scraper.fetch(get('/none'))).resolves.toMatchObject({ status: 204 });
  });

  it.each([
    ['is corrupt', 'not gzip', 'gzip'],
    ['has an unknown encoding', 'x', 'zstd'],
    ['is too large', gzipSync('x'.repeat(2000)), 'gzip'],
  ])('reports a refusal whose body %s', async (_name, body, encoding) => {
    network.routes.set(
      `${SITE}/`,
      reply(429, body, { 'content-encoding': encoding, 'retry-after': '120' }),
    );
    const under = start({ maxResponseBytes: 1000, maxRetries: 2 });
    await expect(under.scraper().fetch(get())).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retry: { retryAfterMs: 120_000 },
    });
    expect(network.received).toHaveLength(1);
    expect(under.runtime.status('sample').health).toBe('rate-limited');
  });

  it('asks no decoder of a response that cannot have a body', async () => {
    network.routes.set(`${SITE}/`, reply(204, '', { 'content-encoding': 'zstd' }));
    await expect(start().scraper().fetch(get())).resolves.toMatchObject({ status: 204 });
  });

  it.each([
    ['a body that is too large', reply(200, 'x'.repeat(2000))],
    [
      'a small body that expands too far',
      reply(200, gzipSync('x'.repeat(100_000)), { 'content-encoding': 'gzip' }),
    ],
    ['an unknown encoding', reply(200, 'x', { 'content-encoding': 'compress' })],
    ['stacked encodings', reply(200, 'x', { 'content-encoding': 'gzip, gzip' })],
    ['a corrupt body', reply(200, 'not gzip', { 'content-encoding': 'gzip' })],
  ])('refuses %s', async (_name, handler) => {
    network.routes.set(`${SITE}/`, handler);
    await expect(start({ maxResponseBytes: 1000 }).scraper().fetch(get())).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  it('sends the headers a provider may set, and no others', async () => {
    network.routes.set(`${SITE}/`, reply(200));
    await start()
      .scraper()
      .fetch(
        get('/', {
          headers: {
            accept: 'application/json',
            'accept-language': 'pt-BR',
            'x-requested-with': 'XMLHttpRequest',
          },
        }),
      );
    expect(network.received[0]?.headers).toMatchObject({
      accept: 'application/json',
      'accept-language': 'pt-BR',
      'x-requested-with': 'XMLHttpRequest',
    });
  });

  it.each([
    { 'user-agent': 'other' },
    { authorization: 'Bearer x' },
    { cookie: 'a=b' },
    { host: OTHER },
    { accept: 'a\r\nx-evil: 1' },
  ])('refuses the header %j before sending anything', async (headers) => {
    await expect(start().scraper().fetch(get('/', { headers }))).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(network.connections).toEqual([]);
  });

  it.each([
    [
      { type: 'form', fields: { q: 'a b', page: '2' } },
      'application/x-www-form-urlencoded;charset=UTF-8',
      'q=a+b&page=2',
    ],
    [{ type: 'json', value: { q: ['a'] } }, 'application/json', '{"q":["a"]}'],
  ] as const)('posts a %s body', async (body, type, sent) => {
    network.routes.set(`${SITE}/find`, reply(200));
    await start()
      .scraper()
      .fetch(get('/find', { method: 'POST', body }));
    expect(network.received[0]).toMatchObject({ method: 'POST', body: sent });
    expect(network.received[0]?.headers).toMatchObject({
      'content-type': type,
      'content-length': String(sent.length),
    });
  });

  it('posts without a body', async () => {
    network.routes.set(`${SITE}/find`, reply(200));
    await start()
      .scraper()
      .fetch(get('/find', { method: 'POST' }));
    expect(network.received[0]).toMatchObject({ method: 'POST', body: '' });
  });

  it('refuses a method or transport the manifest does not declare', async () => {
    const { scraper } = start();
    const narrow = scraper('narrow', {
      capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
    });
    await expect(narrow.fetch(get('/', { method: 'POST' }))).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    await expect(narrow.render(get())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(network.connections).toEqual([]);
  });
});

describe('egress policy over HTTP', () => {
  it('denies another provider’s host, even one that exists', async () => {
    network.routes.set(`${OTHER}/`, reply(200, 'secret'));
    const { scraper, logger } = start();
    await expect(scraper().fetch({ host: OTHER, path: '/' })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(network.connections).toEqual([]);
    expect(logger.entries).toContainEqual(
      expect.objectContaining({ level: 'warn', message: 'request denied by network policy' }),
    );
  });

  it.each(['127.0.0.1', '10.0.0.8', '169.254.169.254', '::1', 'fd00::1'])(
    'denies a declared host that resolves to %s',
    async (address) => {
      network.dns.set(SITE, [address]);
      await expect(start().scraper().fetch(get())).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
      expect(network.connections).toEqual([]);
    },
  );

  it('is not fooled by a name that changes its answer between requests', async () => {
    const answers = [[PUBLIC_ADDRESS], ['127.0.0.1']];
    network.dns.set(SITE, () => answers.shift() ?? ['127.0.0.1']);
    network.routes.set(`${SITE}/`, reply(200));
    const scraper = start().scraper();

    await scraper.fetch(get());
    await expect(scraper.fetch(get())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.connections).toEqual([{ address: PUBLIC_ADDRESS, port: 443 }]);
  });

  it.each([
    `https://${OTHER}/`,
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://169.254.169.254/latest/meta-data',
    `http://${SITE}/`,
    `https://${SITE}:8443/`,
    `https://user:pw@${SITE}/`,
    'https://[bad',
  ])('does not follow a redirect to %s', async (location) => {
    network.routes.set(`${SITE}/`, reply(302, '', { location }));
    await expect(start().scraper().fetch(get())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.received).toHaveLength(1);
  });

  it('checks the address again after a redirect to another declared host', async () => {
    network.dns.set(CDN, ['192.168.0.1']);
    network.routes.set(`${SITE}/`, reply(302, '', { location: `https://${CDN}/` }));
    await expect(start().scraper().fetch(get())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(CDN)).toEqual([]);
  });

  it.each([301, 302, 303])('turns a POST into a GET on a %i redirect', async (status) => {
    network.routes.set(`${SITE}/find`, reply(status, '', { location: `https://${CDN}/result#x` }));
    network.routes.set(`${CDN}/result`, reply(200, 'there'));
    const response = await start()
      .scraper()
      .fetch(get('/find', { method: 'POST', body: { type: 'form', fields: { q: '1' } } }));
    expect(text(response.body)).toBe('there');
    expect(network.received[1]).toMatchObject({ host: CDN, method: 'GET', body: '' });
  });

  it.each([307, 308])('repeats a POST on a %i redirect on the same host only', async (status) => {
    network.routes.set(`${SITE}/find`, reply(status, '', { location: '/moved' }));
    network.routes.set(`${SITE}/moved`, reply(200));
    network.routes.set(`${SITE}/away`, reply(status, '', { location: `https://${CDN}/` }));
    const scraper = start().scraper();
    const post: Partial<ScraperRequest> = { method: 'POST', body: { type: 'json', value: 1 } };

    await scraper.fetch(get('/find', post));
    expect(network.received[1]).toMatchObject({ method: 'POST', body: '1', url: '/moved' });
    await expect(scraper.fetch(get('/away', post))).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(network.paths(CDN)).toEqual([]);
  });

  it('follows a bodyless 307 to another declared host', async () => {
    network.routes.set(`${SITE}/`, reply(307, '', { location: `https://${CDN}/x` }));
    network.routes.set(`${CDN}/x`, reply(200));
    await expect(start().scraper().fetch(get())).resolves.toMatchObject({ status: 200 });
  });

  it('bounds the number of redirects', async () => {
    network.routes.set(`${SITE}/`, reply(302, '', { location: '/' }));
    await expect(start({ maxRedirects: 2 }).scraper().fetch(get())).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(network.received).toHaveLength(3);
  });

  it('reports a host that cannot be reached', async () => {
    network.unreachable.add(PUBLIC_ADDRESS);
    await expect(start().scraper().fetch(get())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('rejects a certificate for the wrong name', async () => {
    const { scraper } = start();
    const wrong = scraper('wrong', { allowedHosts: ['unlisted.fixture.example'] });
    await expect(
      wrong.fetch({ host: 'unlisted.fixture.example', path: '/' }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(network.received).toEqual([]);
  });
});

describe('source responses', () => {
  it.each([
    [429, {}, '', 'RATE_LIMITED', 'rate-limited'],
    [401, {}, '', 'ACCESS_DENIED', 'blocked'],
    [403, {}, '', 'ACCESS_DENIED', 'blocked'],
    [451, {}, '', 'ACCESS_DENIED', 'blocked'],
    [403, { 'cf-mitigated': 'challenge' }, '', 'CHALLENGE_REQUIRED', 'blocked'],
    [503, {}, '<title>Just a moment...</title>', 'CHALLENGE_REQUIRED', 'blocked'],
    [429, {}, '<div class="h-captcha"></div>', 'CHALLENGE_REQUIRED', 'blocked'],
    [
      200,
      {},
      '<title>Just a moment...</title><script>window._cf_chl_opt={}</script>',
      'CHALLENGE_REQUIRED',
      'blocked',
    ],
  ] as const)('reports a %i %j %j as %s', async (status, headers, body, code, health) => {
    network.routes.set(`${SITE}/`, reply(status, body, headers));
    const { scraper, runtime } = start();

    await expect(scraper().fetch(get())).rejects.toMatchObject({ code });
    expect(runtime.status('sample')).toMatchObject({ health, breaker: 'open' });
    // Suspended: the source is not asked again.
    await expect(scraper().fetch(get())).rejects.toMatchObject({ code });
    expect(network.received).toHaveLength(1);
  });

  it('does not take a captcha in an ordinary form for a challenge', async () => {
    network.routes.set(`${SITE}/`, reply(200, '<form><div class="g-recaptcha"></div></form>'));
    await expect(start().scraper().fetch(get())).resolves.toMatchObject({ status: 200 });
  });

  it('honors Retry-After', async () => {
    network.routes.set(`${SITE}/`, reply(429, '', { 'retry-after': '120' }));
    const scraper = start().scraper();
    await expect(scraper.fetch(get())).rejects.toMatchObject({
      retry: { retryAfterMs: 120_000 },
    });
    await expect(scraper.fetch(get())).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('retries a transient failure of a GET, within limits', async () => {
    let calls = 0;
    network.routes.set(`${SITE}/`, (request, response) => {
      calls += 1;
      reply(calls === 1 ? 502 : 200, 'ok')(request, response);
    });
    await expect(start({ maxRetries: 2 }).scraper().fetch(get())).resolves.toMatchObject({
      status: 200,
    });
    expect(calls).toBe(2);
  });

  it.each([
    ['a POST', 502, { method: 'POST' as const }],
    ['a plain server error', 500, {}],
    ['a refusal', 403, {}],
  ])('never retries %s', async (_name, status, extra) => {
    network.routes.set(`${SITE}/`, reply(status));
    await expect(start({ maxRetries: 2 }).scraper().fetch(get('/', extra))).rejects.toThrow();
    expect(network.received).toHaveLength(1);
  });

  it('retries and then reports an unreachable source', async () => {
    network.routes.set(`${SITE}/`, (_request, response) => response.destroy());
    await expect(start({ maxRetries: 1 }).scraper().fetch(get())).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(network.received).toHaveLength(2);
  });

  it('refuses a source that tries to switch protocols', async () => {
    network.routes.set(`${SITE}/`, (_request, response) => {
      response.socket?.end(
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n',
      );
    });
    await expect(start().scraper().fetch(get())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('cancellation and deadlines', () => {
  const stall: Handler = () => undefined;
  const halfway: Handler = (_request, response) => {
    response.writeHead(200);
    response.write('partial');
  };

  it.each([
    ['before the response', stall],
    ['within the body', halfway],
  ])('cancels a request stalled %s', async (_name, handler) => {
    network.routes.set(`${SITE}/`, handler);
    const controller = new AbortController();
    const { scraper, runtime } = start();
    const pending = scraper('sample', {}, controller.signal).fetch(get());
    await expect.poll(() => network.received.length).toBe(1);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(runtime.status('sample')).toMatchObject({ health: 'healthy', active: 0 });
  });

  it('counts a source that does not answer in time', async () => {
    network.routes.set(`${SITE}/`, stall);
    const { scraper, runtime } = start({ deadlineMs: 300 });
    await expect(scraper().fetch(get())).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(runtime.status('sample')).toMatchObject({ health: 'degraded', active: 0 });
  });

  it('makes no request after the signal or the deadline', async () => {
    const { scraper } = start();
    await expect(scraper('sample', {}, AbortSignal.abort()).fetch(get())).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    const late = scraper('sample', {}, new AbortController().signal, 0);
    await expect(late.fetch(get())).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(network.connections).toEqual([]);
  });

  it('drains on close and then accepts nothing', async () => {
    network.routes.set(`${SITE}/`, stall);
    const { scraper, runtime } = start();
    const active = scraper().fetch(get());
    const queued = scraper().fetch(get('/queued'));
    await expect.poll(() => network.received.length).toBe(1);
    const refused = Promise.all([
      expect(active).rejects.toMatchObject({ code: 'UNAVAILABLE' }),
      expect(queued).rejects.toMatchObject({ code: 'UNAVAILABLE' }),
    ]);

    await runtime.close(50);

    await refused;
    await expect(scraper().fetch(get())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
