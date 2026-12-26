import { createSocket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { chromium, type Browser, type BrowserContextOptions } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
let under: ReturnType<typeof startRuntime>;

// Stands for anything on the server's own network. Nothing may ever reach it.
let internal: Server;
let internalHits = 0;
let internalUrl: string;

beforeAll(async () => {
  network = await startFixtureNetwork();
  internal = createServer((_request, response) => response.end('internal'));
  internal.on('connection', () => {
    internalHits += 1;
  });
  await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
  internalUrl = `127.0.0.1:${String((internal.address() as AddressInfo).port)}`;
});
beforeEach(() => {
  under = startRuntime(network);
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
  expect(internalHits).toBe(0);
});
afterAll(async () => {
  await network.close();
  internal.close();
});

async function withLimits(limits: Parameters<typeof startRuntime>[1]) {
  await under.runtime.close(0);
  under = startRuntime(network, limits);
}

const home = (body: string, headers: Record<string, string> = {}) => {
  network.routes.set(`${SITE}/`, reply(200, body, headers));
};
const render = (extra: { waitForSelector?: string } = {}) =>
  under.scraper().render({ host: SITE, path: '/', ...extra });
const script = (body: string) => reply(200, body, { 'content-type': 'text/javascript' });
/** Runs in the page and puts what it returns into `#out`. */
const probe = (body: string) =>
  `<body><script>(async () => { ${body} })().then((value) => {
     const out = document.createElement('p'); out.id = 'out'; out.textContent = value;
     document.body.append(out);
   });</script>`;
const output = (html: string) => /<p id="out">([^<]*)<\/p>/.exec(html)?.[1];
const attempt = (url: string) =>
  `await fetch('${url}', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked')`;

describe('rendering', () => {
  it('runs scripts and returns the final markup', async () => {
    home('<script>document.body.append("built by script")</script>');
    const page = await render();
    expect(page).toMatchObject({ status: 200 });
    expect(page.html).toContain('built by script');
  });

  it('waits for a selector and sends the query', async () => {
    network.routes.set(
      `${SITE}/list`,
      reply(
        200,
        `<script>setTimeout(() => document.body.innerHTML = '<ul class="r"></ul>', 50)</script>`,
      ),
    );
    const page = await under
      .scraper()
      .render({ host: SITE, path: '/list', query: { q: 'a b' }, waitForSelector: 'ul.r' });
    expect(page.html).toContain('class="r"');
    expect(network.paths(SITE)).toContain('/list?q=a+b');
  });

  it('returns a page that is merely not found', async () => {
    network.routes.set(`${SITE}/`, reply(404, '<p>nothing here</p>'));
    await expect(render()).resolves.toMatchObject({ status: 404 });
  });

  it.each([
    [403, '<p>no</p>', 'ACCESS_DENIED'],
    [429, '<p>slow down</p>', 'RATE_LIMITED'],
    [503, '<title>Just a moment...</title>', 'CHALLENGE_REQUIRED'],
  ])('reports a %i page at once, without waiting for content', async (status, body, code) => {
    network.routes.set(`${SITE}/`, reply(status, body));
    await expect(render({ waitForSelector: '.never' })).rejects.toMatchObject({ code });
    expect(network.paths(SITE)).toHaveLength(1);
  });
});

describe('the document a render reports', () => {
  const short = (waitForSelector?: string) =>
    under
      .scraper('sample', {}, new AbortController().signal, 8000)
      .render({ host: SITE, path: '/', ...(waitForSelector ? { waitForSelector } : {}) });
  const goOn = (path: string) =>
    `<script>setTimeout(() => location.href = '${path}', 100)</script>`;

  it('reports a refusal whose page never finishes loading', async () => {
    network.routes.set(
      `${SITE}/`,
      reply(429, '<body><script src="/slow.js"></script>', { 'retry-after': '60' }),
    );
    network.routes.set(`${SITE}/slow.js`, () => undefined);
    await expect(short()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retry: { retryAfterMs: 60_000 },
    });
  });

  it.each([
    ['is refused', reply(403, '<p id="late">no</p>'), 'ACCESS_DENIED'],
    ['is refused and lacks the selector', reply(403, '<p>no</p>'), 'ACCESS_DENIED'],
    [
      'is a challenge',
      reply(
        200,
        '<title>Just a moment...</title><script>window._cf_chl_opt = {}</script><p id="late">',
      ),
      'CHALLENGE_REQUIRED',
    ],
  ])('fails when a later document %s', async (_name, next, code) => {
    home(goOn('/next'));
    network.routes.set(`${SITE}/next`, next);
    await expect(short('#late')).rejects.toMatchObject({ code });
    expect(under.runtime.status('sample').health).not.toBe('healthy');
  });

  it('returns the status of the document whose markup it returns', async () => {
    home(goOn('/next'));
    network.routes.set(`${SITE}/next`, reply(404, '<p id="late">gone</p>'));
    await expect(short('#late')).resolves.toMatchObject({ status: 404 });
  });
});

describe('ad blocking', () => {
  it('keeps advertising requests from being made', async () => {
    home(
      `<body><script src="/app.js"></script><script src="/ads/banner.js"></script>` +
        `<script src="https://${CDN}/lib.js"></script><script src="https://${CDN}/ads.js"></script>` +
        probe(`await fetch('/adserver/track').catch(() => {}); return document.body.dataset.ran;`),
    );
    const ran = (name: string) =>
      script(`document.body.dataset.ran = (document.body.dataset.ran || '') + '${name};'`);
    network.routes.set(`${SITE}/app.js`, ran('app'));
    network.routes.set(`${SITE}/ads/banner.js`, ran('ad'));
    network.routes.set(`${CDN}/lib.js`, ran('lib'));
    network.routes.set(`${CDN}/ads.js`, ran('cdn-ad'));

    const page = await render({ waitForSelector: '#out' });

    expect(output(page.html)).toBe('app;lib;');
    expect(network.paths(SITE).sort()).toEqual(['/', '/app.js']);
    expect(network.paths(CDN)).toEqual(['/lib.js']);
    expect(under.logger.entries).toContainEqual(
      expect.objectContaining({ fields: { providerId: 'sample', ads: 3, denied: 0 } }),
    );
  });

  it('never loads images, media or fonts', async () => {
    home(
      '<img src="/a.png"><video src="/b.mp4" autoplay></video>' +
        '<style>@font-face { font-family: f; src: url(/c.woff2) }</style>' +
        '<p style="font-family: f">text</p>',
    );
    await render();
    expect(network.paths(SITE)).toEqual(['/']);
  });
});

describe('egress policy in the browser', () => {
  it('denies every request to another source, however it is made', async () => {
    home(
      `<iframe src="https://${OTHER}/frame"></iframe><script src="https://${OTHER}/s.js"></script>` +
        `<link rel="stylesheet" href="https://${OTHER}/s.css">` +
        probe(
          `navigator.sendBeacon('https://${OTHER}/beacon', 'x'); return ${attempt(`https://${OTHER}/fetch`)};`,
        ),
    );
    const page = await render({ waitForSelector: '#out' });
    expect(output(page.html)).toBe('blocked');
    expect(network.paths(OTHER)).toEqual([]);
  });

  it('denies the internal network, by address and by name', async () => {
    network.dns.set(CDN, ['127.0.0.1']);
    home(
      `<iframe src="http://${internalUrl}/frame"></iframe>` +
        probe(
          `return [${attempt(`http://${internalUrl}/`)}, ${attempt(`https://${internalUrl}/`)},` +
            `${attempt('http://localhost:80/')}, ${attempt('https://169.254.169.254/')},` +
            `${attempt('https://[::1]/')}, ${attempt(`https://${CDN}/rebound`)}].join(' ');`,
        ),
    );
    const page = await render({ waitForSelector: '#out' });
    expect(output(page.html)).toBe('blocked blocked blocked blocked blocked blocked');
    expect(network.paths(CDN)).toEqual([]);
  });

  it('refuses to open a host that resolves to a private address', async () => {
    network.dns.set(SITE, ['10.0.0.1']);
    await expect(render()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.connections).toEqual([]);
    expect(under.runtime.status('sample')).toMatchObject({ health: 'healthy' });
  });

  it.each([
    ['another source', () => `https://${OTHER}/`],
    ['an internal address', () => `http://${internalUrl}/`],
    ['an internal address over TLS', () => `https://${internalUrl}/`],
    ['plain HTTP', () => `http://${SITE}/plain`],
    ['another port', () => `https://${SITE}:8443/`],
  ])('denies a page that redirects to %s', async (_name, location) => {
    network.routes.set(`${SITE}/`, reply(302, '', { location: location() }));
    await expect(render()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(OTHER)).toEqual([]);
    expect(network.paths(SITE)).toEqual(['/']);
    expect(under.runtime.status('sample')).toMatchObject({ health: 'healthy' });
  });

  it.each([
    ['another source', () => `https://${OTHER}/`],
    ['an internal address', () => `http://${internalUrl}/`],
  ])('denies a page whose script leads to %s', async (_name, location) => {
    home(`<body><p>original</p><script>location.href = '${location()}'</script>`);
    await expect(render()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(OTHER)).toEqual([]);
  });

  it('follows a redirect between declared hosts', async () => {
    network.routes.set(`${SITE}/`, reply(302, '', { location: `https://${CDN}/to` }));
    network.routes.set(`${CDN}/to`, reply(200, 'arrived'));
    await expect(render()).resolves.toMatchObject({ status: 200 });
  });

  it('does not let a redirected subresource escape', async () => {
    network.routes.set(`${SITE}/s.js`, reply(302, '', { location: `https://${OTHER}/s.js` }));
    network.routes.set(`${SITE}/i`, reply(302, '', { location: `http://${internalUrl}/` }));
    home(`<script src="/s.js"></script><iframe src="/i"></iframe>`);
    await render();
    expect(network.paths(OTHER)).toEqual([]);
  });

  it('offers no socket, peer connection, worker or popup to get around the policy', async () => {
    home(
      probe(`
        const socket = await new Promise((resolve) => {
          const ws = new WebSocket('wss://' + location.host + '/socket');
          ws.onclose = () => resolve('closed');
        });
        const worker = await navigator.serviceWorker.register('/sw.js')
          .then((found) => (found ? 'registered' : 'none'), () => 'refused');
        window.open('/popup');
        return [socket, typeof RTCPeerConnection, typeof WebTransport, worker === 'registered'];`),
    );
    network.routes.set(`${SITE}/sw.js`, script(''));
    const page = await render({ waitForSelector: '#out' });
    expect(output(page.html)).toBe('closed,undefined,undefined,false');
    expect(network.paths(SITE)).not.toContain('/socket');
    expect(network.paths(SITE)).not.toContain('/sw.js');
  });

  it('sends no datagram past the proxy, even from a frame the page makes itself', async () => {
    let datagrams = 0;
    const listener = createSocket('udp4');
    listener.on('message', () => {
      datagrams += 1;
    });
    await new Promise<void>((resolve) => listener.bind(0, '127.0.0.1', resolve));
    const stun = `stun:127.0.0.1:${String(listener.address().port)}`;
    // A new blank frame has its own globals, which the page script could not have touched.
    home(
      probe(`
        const frame = document.body.appendChild(document.createElement('iframe'));
        const Peer = window.RTCPeerConnection ?? frame.contentWindow.RTCPeerConnection;
        if (!Peer) return 'no peer connections';
        const peer = new Peer({ iceServers: [{ urls: '${stun}' }] });
        peer.createDataChannel('x');
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return 'tried';`),
    );

    const page = await render({ waitForSelector: '#out' });
    listener.close();

    expect(output(page.html)).toBeDefined();
    expect(datagrams).toBe(0);
  });

  it.each([
    ['plain', 'http://169.254.169.254/latest'],
    ['TLS', 'https://169.254.169.254/latest'],
  ])('sends a %s redirect to a link-local address through the proxy', async (_name, location) => {
    network.routes.set(`${SITE}/s.js`, reply(302, '', { location }));
    home('<script src="/s.js"></script>');
    await render();
    // Counted by the proxy: the browser did not connect by itself.
    expect(under.logger.entries).toContainEqual(
      expect.objectContaining({ fields: { providerId: 'sample', ads: 0, denied: 1 } }),
    );
  });

  it('refuses a download', async () => {
    home('binary', {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment',
    });
    await expect(render()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('isolation and limits', () => {
  it('starts every render without cookies or storage from an earlier one', async () => {
    network.routes.set(
      `${SITE}/set`,
      reply(200, '<script>localStorage.a = "1"</script>', {
        'set-cookie': 'session=secret; Secure',
      }),
    );
    home(probe(`return [document.cookie, localStorage.a].join('|');`));

    await under.scraper().render({ host: SITE, path: '/set' });
    const again = await render({ waitForSelector: '#out' });
    const another = await under
      .scraper('second')
      .render({ host: SITE, path: '/', waitForSelector: '#out' });

    expect(output(again.html)).toBe('|');
    expect(output(another.html)).toBe('|');
    expect(network.received.every((request) => request.headers.cookie === undefined)).toBe(true);
  });

  it('refuses a page that grows too large', async () => {
    await withLimits({ maxResponseBytes: 2000 });
    home('<body><script>document.body.append("x".repeat(100000))</script>');
    await expect(render()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it.each([
    ['sends too much', reply(200, 'x'.repeat(200_000))],
    [
      'expands too far',
      reply(200, gzipSync('x'.repeat(5_000_000)), { 'content-encoding': 'gzip' }),
    ],
  ])('stops a page whose data %s', async (_name, handler: Handler) => {
    await withLimits({ renderMaxBytes: 100_000 });
    network.routes.set(`${SITE}/big`, handler);
    home(probe(`await (await fetch('/big')).text().catch(() => {}); return 'done';`));
    await expect(render({ waitForSelector: '#out' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  it('bounds the number of requests of one page', async () => {
    await withLimits({ renderMaxRequests: 3 });
    home([1, 2, 3, 4, 5].map((n) => `<script src="/s${String(n)}.js"></script>`).join(''));
    await render();
    expect(network.paths(SITE)).toHaveLength(3);
  });

  it('counts redirect hops against the request limit of one page', async () => {
    await withLimits({ renderMaxRequests: 3 });
    home('<script src="/hop/0"></script>');
    for (let hop = 0; hop < 15; hop += 1) {
      network.routes.set(
        `${SITE}/hop/${String(hop)}`,
        reply(302, '', { location: String(hop + 1) }),
      );
    }
    await expect(render()).rejects.toMatchObject({ message: 'The page made too many requests' });
    expect(network.paths(SITE).length).toBeLessThan(10);
  });

  it('gives the source the same name as the HTTP transport does', async () => {
    home('<p>x</p>');
    await render();
    expect(network.received[0]?.headers['user-agent']).toBe('Trickstarr/0.0.0-dev');
  });

  it('times out waiting for content that never appears', async () => {
    await withLimits({ deadlineMs: 2000 });
    home('<p>static</p>');
    await expect(render({ waitForSelector: '.never' })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(under.runtime.status('sample')).toMatchObject({ active: 0 });
  });

  it('cancels a render', async () => {
    network.routes.set(`${SITE}/`, () => undefined);
    const controller = new AbortController();
    const pending = under
      .scraper('sample', {}, controller.signal)
      .render({ host: SITE, path: '/' });
    await expect.poll(() => network.received.length, { timeout: 10_000 }).toBe(1);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(under.runtime.status('sample')).toMatchObject({ health: 'healthy', active: 0 });
  });

  it('reports a host that cannot be reached as the source’s failure', async () => {
    network.unreachable.add(PUBLIC_ADDRESS);
    await expect(render()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(under.runtime.status('sample')).toMatchObject({ health: 'degraded' });
  });

  it('reports a source that drops the connection', async () => {
    network.routes.set(`${SITE}/`, (_request, response) => response.destroy());
    await expect(render()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(under.runtime.status('sample')).toMatchObject({ health: 'degraded' });
  });
});

describe('network governance of a page', () => {
  const scripts = (count: number) =>
    Array.from({ length: count }, (_, n) => `<script src="/s${String(n)}.js"></script>`).join('');
  /** The shortest time between two connections, less what the clock and event loop may add. */
  const gaps = () =>
    network.connectedAt.slice(1).map((at, i) => at - (network.connectedAt[i] ?? 0));

  it('spaces the navigation, subresources and redirect hops alike', async () => {
    await withLimits({ requestsPerSecond: 5, burst: 1 });
    network.routes.set(`${SITE}/`, reply(302, '', { location: '/home' }));
    network.routes.set(
      `${SITE}/home`,
      reply(200, `<script src="https://${CDN}/a.js"></script>${scripts(2)}`),
    );
    network.routes.set(`${CDN}/a.js`, reply(302, '', { location: `https://${SITE}/b.js` }));
    await render();
    expect(network.paths(SITE).sort()).toEqual(['/', '/b.js', '/home', '/s0.js', '/s1.js']);
    expect(network.connectedAt).toHaveLength(6);
    expect(Math.min(...gaps())).toBeGreaterThan(180);
  });

  it('holds two sources to the global rate together, and serves both', async () => {
    await withLimits({ globalRequestsPerSecond: 10, globalBurst: 1 });
    home(scripts(6));
    const start = Date.now();
    const ends = await Promise.all(
      ['one', 'two'].map(async (id) => {
        await under.scraper(id).render({ host: SITE, path: '/' });
        return Date.now() - start;
      }),
    );
    expect(network.connectedAt).toHaveLength(14);
    expect(Math.min(...gaps())).toBeGreaterThan(80);
    // Had one waited for the other, it would have taken half as long.
    expect(Math.min(...ends) / Math.max(...ends)).toBeGreaterThan(0.6);
  });

  it('ends a page that asks for more than its time allows', async () => {
    await withLimits({ requestsPerSecond: 1, burst: 2 });
    home(scripts(20));
    const slow = under
      .scraper('sample', {}, new AbortController().signal, 3000)
      .render({ host: SITE, path: '/' });
    await expect(slow).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(network.received.length).toBeLessThanOrEqual(5);
    expect(under.runtime.status('sample')).toMatchObject({ health: 'healthy', active: 0 });
  });

  it('sends nothing more once another call has the source suspended', async () => {
    await withLimits({ requestsPerSecond: 4, burst: 1, sourceConcurrency: 2 });
    network.routes.set(`${SITE}/denied`, reply(403));
    home(scripts(20));
    const policy = { ratePolicy: { requestsPerSecond: 100, burst: 100, maxConcurrency: 2 } };
    const page = under.scraper('sample', policy).render({ host: SITE, path: '/' });
    const ended = expect(page).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect.poll(() => network.received.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(
      under.scraper('sample', policy).fetch({ host: SITE, path: '/denied' }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await ended;
    const sent = network.received.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(network.received).toHaveLength(sent);
  });

  it('gives up what a cancelled page was waiting for', async () => {
    await withLimits({ requestsPerSecond: 1, burst: 2 });
    home(scripts(20));
    const controller = new AbortController();
    const page = under.scraper('sample', {}, controller.signal).render({ host: SITE, path: '/' });
    await expect.poll(() => network.received.length, { timeout: 10_000 }).toBe(2);
    controller.abort();
    await expect(page).rejects.toMatchObject({ code: 'CANCELLED' });

    const start = Date.now();
    await under.scraper().fetch({ host: SITE, path: '/' });
    expect(Date.now() - start).toBeLessThan(2500);
  });

  it('counts what interception never sees, and holds it to the same limit', async () => {
    await withLimits({ renderMaxRequests: 5 });
    // Prefetched by the browser itself, which reports nothing to the page's routes.
    const urls = Array.from({ length: 12 }, (_, n) => `/ahead/${String(n)}`);
    const rules = JSON.stringify({
      prefetch: [{ source: 'list', urls, eagerness: 'immediate' }],
    });
    home(
      `<script type="speculationrules">${rules}</script>` +
        probe(`await new Promise((resolve) => setTimeout(resolve, 5000)); return 'done';`),
    );
    await expect(render({ waitForSelector: '#out' })).rejects.toMatchObject({
      message: 'The page made too many requests',
    });
    expect(network.paths(SITE).filter((path) => path.startsWith('/ahead/'))).not.toEqual([]);
    expect(network.received.length).toBeLessThanOrEqual(5);
  });

  it('connects to nothing for a preconnect', async () => {
    home(`<link rel="preconnect" href="https://${CDN}"><p>x</p>`);
    await render();
    expect(network.connections).toHaveLength(1);
  });
});

describe('a page may only read', () => {
  it('sends no write, whatever sends it', async () => {
    const log = `${SITE}/shared.js`;
    network.routes.set(
      log,
      script(`onconnect = async ({ ports: [port] }) => {
        // Without a body, only the method gives it away. No route ever sees this one.
        const post = await fetch('/w/shared', { method: 'DELETE' })
          .then(() => 'reached', () => 'blocked');
        const socket = await new Promise((resolve) => {
          const ws = new WebSocket('wss://' + location.host + '/w/socket');
          ws.onopen = () => resolve('open'); ws.onclose = () => resolve('closed');
        });
        port.postMessage(post + ' ' + socket);
      };`),
    );
    network.routes.set(
      `${SITE}/worker.js`,
      script(`(async () => {
        const post = await fetch('/w/worker', { method: 'DELETE' })
          .then(() => 'reached', () => 'blocked');
        postMessage(post);
      })();`),
    );
    home(
      `<a id="link" href="#here" ping="/w/ping">x</a>` +
        `<iframe name="target"></iframe>` +
        `<form id="form" method="post" action="/w/form" target="target"></form>` +
        probe(`
          const send = (method, extra = {}) => fetch('/w/' + method, { method, ...extra })
            .then(() => 'reached', () => 'blocked');
          const results = [];
          for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
            results.push(await send(method));
          }
          results.push(await send('POST', { keepalive: true, body: 'x' }));
          navigator.sendBeacon('/w/beacon', 'x');
          if (window.fetchLater) fetchLater('/w/later', { method: 'POST', body: 'x', activateAfter: 0 });
          document.getElementById('link').click();
          document.getElementById('form').submit();
          const worker = new Worker('/worker.js');
          results.push(await new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data))));
          const shared = new SharedWorker('/shared.js');
          results.push(await new Promise((resolve) => (shared.port.onmessage = (e) => resolve(e.data))));
          await new Promise((resolve) => setTimeout(resolve, 300));
          return results.join(' ');`),
    );
    const page = await render({ waitForSelector: '#out' });
    expect(output(page.html)).toBe(`${'blocked '.repeat(8)}closed`);
    expect(network.paths(SITE)).toContain('/shared.js');
    expect(network.paths(SITE).filter((path) => path.startsWith('/w/'))).toEqual([]);
    expect(network.received.every(({ method }) => method === 'GET')).toBe(true);
  });

  it('may still use GET and HEAD, across declared hosts too', async () => {
    const cors = { 'access-control-allow-origin': '*' };
    network.routes.set(`${CDN}/data`, reply(200, 'data', cors));
    network.routes.set(`${SITE}/size`, reply(200, 'x', { 'x-size': '7' }));
    home(
      probe(`
        const head = await fetch('/size', { method: 'HEAD' });
        // The extra header makes the browser ask for permission first.
        const data = await fetch('https://${CDN}/data', { headers: { 'x-extra': '1' } });
        return head.headers.get('x-size') + (await data.text());`),
    );
    const page = await render({ waitForSelector: '#out' });
    expect(output(page.html)).toBe('7data');
    expect(network.received.map(({ method }) => method).sort()).toEqual(['GET', 'GET', 'HEAD']);
  });

  it.each([301, 302, 303, 307, 308])('follows a %i with GET', async (status) => {
    network.routes.set(`${SITE}/`, reply(status, '', { location: '/next' }));
    network.routes.set(`${SITE}/next`, reply(200, 'arrived'));
    const page = await render();
    expect(page.html).toContain('arrived');
    expect(network.received.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /',
      'GET /next',
    ]);
  });

  it('does not submit a form in place of the page', async () => {
    home('<form method="post" action="/submit"></form><script>document.forms[0].submit()</script>');
    await render().catch(() => undefined);
    expect(network.paths(SITE)).toEqual(['/']);
  });

  it.each([
    ['answers 503', reply(503, 'busy'), 'UNAVAILABLE'],
    ['drops the connection', (_request, response) => response.destroy(), 'UNAVAILABLE'],
  ])('is not loaded again after the source %s', async (_name, handler, code) => {
    await withLimits({ maxRetries: 3 });
    network.routes.set(`${SITE}/`, handler);
    await expect(render()).rejects.toMatchObject({ code });
    expect(network.paths(SITE)).toEqual(['/']);
  });
});

describe('the credentials of the proxy', () => {
  /** What Playwright was given for each context. */
  function spy() {
    const given: NonNullable<BrowserContextOptions['proxy']>[] = [];
    const browsers: Browser[] = [];
    const launch = chromium.launch.bind(chromium);
    vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
      const browser = await launch(options);
      browsers.push(browser);
      const newContext = browser.newContext.bind(browser);
      vi.spyOn(browser, 'newContext').mockImplementation((context) => {
        if (context?.proxy !== undefined) given.push(context.proxy);
        return newContext(context);
      });
      return browser;
    });
    return { given, browsers };
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('differ between renders, and reach neither the source nor the log', async () => {
    const { given } = spy();
    const challenge = { 'www-authenticate': 'Basic realm="source"' };
    network.routes.set(`${SITE}/private`, reply(401, 'no', challenge));
    network.routes.set(
      `${SITE}/proxied`,
      reply(407, 'no', { 'proxy-authenticate': 'Basic realm="source"' }),
    );
    home(
      probe(`
        for (const path of ['/private', '/proxied', 'https://${CDN}/private']) {
          await fetch(path).catch(() => {});
        }
        return 'done';`),
    );
    network.routes.set(`${CDN}/private`, reply(401, 'no', challenge));
    await render({ waitForSelector: '#out' });
    await expect(
      under.scraper('second').render({ host: SITE, path: '/private' }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    expect(network.paths(SITE)).toEqual(['/', '/private', '/proxied', '/private']);
    for (const { headers } of network.received) {
      expect(headers).not.toHaveProperty('authorization');
      expect(headers).not.toHaveProperty('proxy-authorization');
    }
    expect(given).toHaveLength(2);
    expect(given[0]?.password).not.toBe(given[1]?.password);
    const written = JSON.stringify(under.logger.entries);
    expect(under.logger.entries).not.toEqual([]);
    for (const { username, password } of given) {
      const token = Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64');
      expect(written).not.toContain(password);
      expect(written).not.toContain(token);
    }
  });

  it('are gone with everything else when the browser crashes', async () => {
    const { given, browsers } = spy();
    let dropped: () => void = () => undefined;
    const cut = new Promise<void>((resolve) => (dropped = resolve));
    network.routes.set(`${SITE}/`, (_request, response) => {
      response.once('close', dropped);
    });
    const pending = render();
    const failed = expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect.poll(() => network.received.length, { timeout: 10_000 }).toBe(1);

    const session = await browsers[0]?.newBrowserCDPSession();
    void session?.send('Browser.crash').catch(() => undefined);

    await Promise.all([failed, cut]);
    expect(under.runtime.status('sample').active).toBe(0);
    await expect(fetch(given[0]?.server ?? '')).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    });

    home('<p>back</p>');
    await expect(under.scraper('second').render({ host: SITE, path: '/' })).resolves.toMatchObject({
      status: 200,
    });
  });

  it('are gone when the time runs out on a page that never yields', async () => {
    const { given } = spy();
    home('<body><script>setTimeout(() => { for (;;); }, 200)</script>');
    const busy = under
      .scraper('sample', {}, new AbortController().signal, 4000)
      .render({ host: SITE, path: '/', waitForSelector: '.never' });
    await expect(busy).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(under.runtime.status('sample').active).toBe(0);
    await expect(fetch(given[0]?.server ?? '')).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    });
  });
});
