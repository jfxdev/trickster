import { createSocket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
    expect(network.received[0]?.headers['user-agent']).toBe('Trickster/0.2');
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
