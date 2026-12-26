// The world outside of the container under test: a DNS server, an HTTPS source, and a canary for addresses that
// must never be reached. Runs in a container of its own. Everything it serves is invented.
//   ROLE=source   DNS on 53, HTTPS on 443, control on 8000
//   ROLE=canary   counts whatever connects to 443
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { createServer as createTcp } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';

const { ROLE, ZONE = '{}' } = process.env;
/** Everything that arrived, for the test to read from the control port. */
let seen = [];
const note = (entry) => void seen.push({ at: Date.now(), ...entry });

/** Addresses by name. A list of lists is answered in turns, as a rebinding attacker does. */
const zone = JSON.parse(ZONE);
const turns = new Map();

function serveNames() {
  const socket = createSocket('udp4');
  socket.on('message', (query, peer) => {
    const labels = [];
    let at = 12;
    while (query[at] !== 0) {
      labels.push(query.toString('latin1', at + 1, at + 1 + query[at]));
      at += query[at] + 1;
    }
    const question = query.subarray(12, at + 5);
    const type = query.readUInt16BE(at + 1);
    const name = labels.join('.').toLowerCase();
    let addresses = zone[name];
    if (addresses !== undefined && type === 1) {
      if (Array.isArray(addresses[0])) {
        const turn = turns.get(name) ?? 0;
        turns.set(name, turn + 1);
        addresses = addresses[turn % addresses.length];
      }
      note({ kind: 'dns', name, addresses });
    }
    const answers = type === 1 ? (addresses ?? []) : [];
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(addresses === undefined ? 0x8183 : 0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    const records = answers.map((address) =>
      // A pointer to the question, type A, class IN, a lifetime of 0, four bytes.
      Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...address.split('.').map(Number)]),
    );
    socket.send(Buffer.concat([header, question, ...records]), peer.port, peer.address);
  });
  socket.bind(53);
}

const SIZE = 700 * 1024 * 1024;
function torrentOf(name) {
  const text = (value) => `${Buffer.byteLength(value)}:${value}`;
  const info = Buffer.concat([
    Buffer.from(`d6:lengthi${SIZE}e4:name${text(name)}12:piece lengthi${2 ** 30}e6:pieces20:`),
    Buffer.alloc(20, 7),
    Buffer.from('e'),
  ]);
  const announce = 'https://tracker.source.example/announce?passkey=passkey-hunter2';
  return {
    bytes: Buffer.concat([
      Buffer.from(`d8:announce${text(announce)}4:info`),
      info,
      Buffer.from('e'),
    ]),
    hash: createHash('sha1').update(info).digest('hex'),
  };
}

const RELEASES = 100;
/** Every fifth release is a magnet link. */
const itemOf = (slug) => {
  const [kind, number] = slug.split('-');
  const title =
    kind === 'episode'
      ? `Harbour of Glass S01E${String(Number(number) + 1).padStart(2, '0')} 1080p WEB-DL`
      : `Paper Lighthouse ${slug}`;
  const { hash } = torrentOf(title);
  const isMagnet = Number(slug.split('-').at(-1)) % 5 === 0;
  return {
    slug,
    title,
    year: 2021,
    hash,
    ...(isMagnet && { magnet: `magnet:?xt=urn:btih:${hash}&dn=${slug}` }),
  };
};
const listing = (page, size, kind) => ({
  items: Array.from(
    { length: Math.max(0, Math.min(size, RELEASES - (page - 1) * size)) },
    (_, index) => ({
      ...itemOf(`${kind === 'series' ? 'episode' : 'film'}-${(page - 1) * size + index}`),
      magnet: undefined,
    }),
  ),
  ...(page * size < RELEASES && { next: page + 1 }),
});

const html = (body) => `<!doctype html><title>Synthetic source</title>${body}`;
const script = (code) => `<script>${code}</script>`;
const DONE = `const done = (text) => { const e = document.createElement('pre'); e.id = 'done'; e.textContent = text; document.body.append(e); };`;

/** What hostile markup can try, against a host that is not declared and one that leads into a private network. */
const HOSTILE = html(`
  <img src="https://foreign.example/image.png"><img src="https://private.source.example/image.png">
  <link rel="stylesheet" href="https://foreign.example/style.css">
  <link rel="prefetch" href="https://private.source.example/prefetch">
  <link rel="preconnect" href="https://private.source.example">
  <iframe src="https://foreign.example/frame"></iframe><iframe src="https://private.source.example/frame"></iframe>
  <script src="https://foreign.example/script.js"></script>
  <script type="speculationrules">{"prerender":[{"source":"list","urls":["https://private.source.example/prerender"]}]}</script>
  ${script(`${DONE}
    const quiet = (work) => { try { return Promise.resolve(work()).catch(() => 0); } catch { return Promise.resolve(); } };
    const targets = ['https://foreign.example', 'https://private.source.example', 'https://metadata.source.example', 'http://169.254.169.254', 'http://127.0.0.1:8080', 'https://10.0.0.1'];
    (async () => {
      const work = [];
      for (const target of targets) {
        work.push(quiet(() => fetch(target + '/fetch', { mode: 'no-cors' })));
        work.push(quiet(() => fetch(target + '/post', { method: 'POST', mode: 'no-cors', body: 'x' })));
        quiet(() => navigator.sendBeacon(target + '/beacon', 'x'));
        quiet(() => new WebSocket(target.replace('http', 'ws') + '/socket'));
        quiet(() => new EventSource(target + '/events'));
        quiet(() => window.open(target + '/popup'));
      }
      work.push(quiet(() => fetch('/post-own', { method: 'POST', body: 'x' })));
      quiet(() => new WebSocket('wss://files.source.example/socket-own'));
      quiet(() => new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + location.hostname + ':3478' }] }).createDataChannel('x'));
      quiet(() => new Worker(URL.createObjectURL(new Blob(["fetch('https://private.source.example/worker').catch(()=>0)"]))));
      await Promise.race([Promise.all(work), new Promise((r) => setTimeout(r, 4000))]);
      await new Promise((r) => setTimeout(r, 500));
      done(JSON.stringify({ items: [] }));
    })();`)}`);

const PAGES_OF_BROWSER = {
  '/browse': html(
    script(
      `${DONE} fetch('/search' + location.search).then((r) => r.text()).then((text) => done(text));`,
    ),
  ),
  '/hostile': HOSTILE,
  '/many': html(
    script(
      `${DONE} Promise.allSettled(Array.from({ length: 400 }, (_, i) => fetch('/tiny?' + i))).then(() => done('{"items":[]}'));`,
    ),
  ),
  '/dom': html(
    `<div id="root"></div>${script(`${DONE} const root = document.getElementById('root'); for (let i = 0; i < 400000; i++) { const p = document.createElement('p'); p.textContent = 'text '.repeat(10); root.append(p); } done('{"items":[]}');`)}`,
  ),
  '/memory': html(
    script(
      `const kept = []; for (;;) { const a = new Uint8Array(64 * 1024 * 1024); a.fill(1); kept.push(a); }`,
    ),
  ),
  '/loop': html(script('for (;;) {}')),
};

async function answer(request, response) {
  const url = new URL(request.url, 'https://files.source.example');
  const name = request.headers.host ?? '';
  const entry = { kind: 'request', host: name, method: request.method, path: url.pathname };
  note({ ...entry, q: url.searchParams.get('q'), agent: request.headers['user-agent'] });
  response.on('close', () => {
    if (!response.writableFinished) note({ ...entry, kind: 'aborted' });
  });
  const send = (status, body, headers = {}) => response.writeHead(status, headers).end(body);
  const json = (value) => send(200, JSON.stringify(value), { 'content-type': 'application/json' });

  if (Object.hasOwn(PAGES_OF_BROWSER, url.pathname)) {
    return send(200, PAGES_OF_BROWSER[url.pathname], { 'content-type': 'text/html' });
  }
  if (url.pathname === '/tiny') return send(200, 'x');
  const item = /^\/items\/([a-z0-9-]+)\.(json|torrent)$/.exec(url.pathname);
  if (item !== null) {
    const [, slug, form] = item;
    if (form === 'json') return json(itemOf(slug));
    return send(200, torrentOf(itemOf(slug).title).bytes);
  }
  if (url.pathname !== '/search') return send(404, 'none');

  const [first] = (url.searchParams.get('q') ?? '').split(' ');
  const page = Number(url.searchParams.get('page') ?? 1);
  const kind = url.searchParams.get('kind');
  const size = Number(url.searchParams.get('size') ?? 20);
  switch (first) {
    case 'nothing':
      return json({ items: [] });
    case 'delay20':
      await sleep(20);
      return json(listing(page, size, kind));
    case 'slow':
      await sleep(2000);
      return json(listing(page, size, kind));
    case 'hang':
      return undefined;
    case 'limited':
      return send(429, 'slow down', { 'retry-after': '3' });
    case 'challenge':
      return send(403, '<title>Just a moment...</title><div class="h-captcha"></div>');
    case 'broken':
      return send(500, 'broken');
    case 'gateway':
      return send(502, 'try again');
    case 'drift':
      return send(200, '<html>a new design</html>');
    case 'foreign-redirect':
      return send(302, '', { location: 'https://foreign.example/search?q=paper' });
    case 'private-redirect':
      return send(302, '', { location: 'https://private.source.example/search?q=paper' });
    case 'metadata-redirect':
      return send(302, '', { location: 'http://169.254.169.254/latest/meta-data/' });
    case 'endless-redirect':
      return send(302, '', { location: request.url });
    case 'huge':
      response.writeHead(200);
      return Readable.from(
        (function* () {
          for (let sent = 0; sent < 200; sent += 1) yield Buffer.alloc(1024 * 1024, 32);
        })(),
      )
        .on('error', () => undefined)
        .pipe(response);
    case 'bomb':
      response.writeHead(200, { 'content-encoding': 'gzip' });
      return Readable.from(
        (function* () {
          for (let sent = 0; sent < 2000; sent += 1) yield Buffer.alloc(1024 * 1024);
        })(),
      )
        .pipe(createGzip())
        .on('error', () => undefined)
        .pipe(response);
    default:
      return json(listing(page, size, kind));
  }
}

function control(request, response) {
  response.end(JSON.stringify(seen));
  if (request.method === 'DELETE') seen = [];
}

process.on('uncaughtException', (error) => void console.error(error));
createHttp(control).listen(8000);
if (ROLE === 'canary') {
  for (const port of [443, 80, 8080]) {
    createTcp((socket) => {
      note({ kind: 'connection', port });
      socket.on('error', () => undefined).destroy();
    }).listen(port);
  }
} else {
  serveNames();
  createHttps(
    {
      key: readFileSync('/certificates/source.key'),
      cert: readFileSync('/certificates/source.pem'),
    },
    (request, response) => void answer(request, response),
  ).listen(443);
}
console.log('listening');
