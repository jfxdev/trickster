/**
 * Trickstarr with two synthetic providers, behind a reverse proxy that writes down every request. For checks with
 * real Torznab applications. All works, files and hosts are invented, and no request leaves the machine.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication, staticProviderLoader } from '../../apps/server/dist/index.js';
import { defineProvider, ProviderError } from '../../packages/sdk/dist/index.js';

const SIZE = 700 * 1024 * 1024;
export const TRACKER_SECRET = 'passkey-hunter2';

/** Bencoded metadata of a file that does not exist. The tracker address holds a credential, as many do. */
export function torrentOf(name) {
  const text = (value) => `${Buffer.byteLength(value)}:${value}`;
  const pieces = Buffer.alloc(20, 7);
  const info = Buffer.concat([
    Buffer.from(`d6:lengthi${SIZE}e4:name${text(name)}12:piece lengthi${2 ** 30}e6:pieces20:`),
    pieces,
    Buffer.from('e'),
  ]);
  const announce = `https://tracker.synthetic.example/announce?passkey=${TRACKER_SECRET}`;
  return {
    bytes: Buffer.concat([
      Buffer.from(`d8:announce${text(announce)}4:info`),
      info,
      Buffer.from('e'),
    ]),
    infoHash: createHash('sha1').update(info).digest('hex'),
  };
}

/** Releases of season 2: more than fit into one answer of Torznab. */
export const LONG_SEASON = 130;
const RELEASES = [
  {
    ref: 'film-torrent',
    category: 'movie',
    title: 'The Paper Lighthouse',
    name: 'The.Paper.Lighthouse.2021.1080p.WEB-DL.H264-SYNTH',
    attributes: { year: 2021, imdbId: 'tt9900001', tmdbId: 990001, languages: ['en'] },
  },
  {
    ref: 'film-magnet',
    category: 'movie',
    title: 'The Paper Lighthouse',
    name: 'The.Paper.Lighthouse.2021.720p.WEB-DL.H264-SYNTH',
    attributes: { year: 2021 },
    magnet: true,
  },
  ...[1, 2].map((episode) => ({
    ref: `episode-${episode}`,
    category: 'series',
    title: 'Harbour of Glass',
    name: `Harbour.of.Glass.S01E0${episode}.1080p.WEB-DL.H264-SYNTH`,
    attributes: { season: 1, episode },
    magnet: episode === 2,
  })),
  {
    ref: 'season',
    category: 'series',
    title: 'Harbour of Glass',
    name: 'Harbour.of.Glass.S01.1080p.WEB-DL.H264-SYNTH',
    attributes: { season: 1 },
  },
  ...Array.from({ length: LONG_SEASON }, (_, index) => ({
    ref: `long-${index}`,
    category: 'series',
    title: 'Harbour of Glass',
    name: `Harbour.of.Glass.S02E01.1080p.WEB-DL.H264-SYNTH${index}`,
    attributes: { season: 2, episode: 1 },
  })),
];

const words = (text) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const metadataOf = ({ name, attributes }) => ({
  name,
  description: null,
  bio: null,
  releaseDate: '2026-01-02',
  attributes,
});

function provider(id, category, version, queries) {
  const own = RELEASES.filter((release) => release.category === category);
  return defineProvider({
    manifest: {
      manifestVersion: 1,
      id,
      version,
      sdk: '^0.2.0',
      categories: [category],
      capabilities: {
        transports: ['http'],
        pagination: { mode: 'cursor', maxPageSize: 50 },
        searchFields: category === 'movie' ? ['year'] : ['season', 'episode'],
      },
      allowedHosts: ['files.synthetic.example'],
      ratePolicy: { requestsPerSecond: 10, burst: 10, maxConcurrency: 2 },
      cachePolicy: { searchTtlSeconds: 60, emptyTtlSeconds: 10, healthTtlSeconds: 10 },
      configSchema: { type: 'object', additionalProperties: false },
      maintainers: [{ name: 'Tests' }],
    },
    async search(query) {
      queries.push(query);
      const wanted = words(query.title);
      const from = Number(query.cursor ?? 0);
      const found = own.filter(
        ({ title, attributes }) =>
          wanted.every((word) => words(title).includes(word)) &&
          [null, undefined, attributes.season].includes(query.season) &&
          [null, undefined, attributes.episode].includes(query.episode),
      );
      const items = found.slice(from, from + 50).map((release) => ({
        ref: release.ref,
        category,
        metadata: metadataOf(release),
        infoHash: null,
        sizeBytes: SIZE,
        seeders: 5,
      }));
      return { items, ...(from + 50 < found.length ? { nextCursor: String(from + 50) } : {}) };
    },
    async resolve(ref) {
      const release = own.find((candidate) => candidate.ref === ref);
      if (release === undefined) throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
      const { bytes, infoHash } = torrentOf(release.name);
      const common = { category, metadata: metadataOf(release), infoHash, expiresAt: null };
      if (!release.magnet) return { type: 'torrent', bytes, ...common };
      return {
        type: 'magnet',
        uri: `magnet:?xt=urn:btih:${infoHash}&dn=${release.name}`,
        ...common,
      };
    },
    async health(context) {
      return { status: 'healthy', checkedAt: context.clock.now() };
    },
  });
}

export async function startTrickstarr({
  host,
  port,
  apiKey,
  password,
  version = '1.0.0',
  feed = {},
}) {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-interop-'));
  /** The caller may empty the list of requests, but not that of the answers. */
  const requests = [];
  const answers = [];
  const queries = [];
  const log = [];
  const ids = { 'synthetic-films': 'movie', 'synthetic-series': 'series' };
  const file = join(directory, 'trickstarr.yaml');
  const providers = Object.fromEntries(Object.keys(ids).map((id) => [id, { enabled: true }]));
  writeFileSync(file, JSON.stringify({ version: 1, providers, torznab: { feed } }));

  const application = await createApplication({
    env: {
      TRICKSTARR_PASSWORD: password,
      TRICKSTARR_API_KEY: apiKey,
      TRICKSTARR_HOST: '127.0.0.1',
      TRICKSTARR_PORT: '0',
      TRICKSTARR_LOG_LEVEL: 'debug',
      TRICKSTARR_CONFIG_FILE: file,
      TRICKSTARR_PUBLIC_URL: `http://${host}:${port}/indexer`,
      TRICKSTARR_TRUSTED_PROXIES: '127.0.0.1',
    },
    loader: staticProviderLoader(
      Object.entries(ids).map(([id, category]) => provider(id, category, version, queries)),
    ),
    scrapers: { create: () => ({ fetch: refuse, render: refuse }) },
    logDestination: { write: (line) => void log.push(line) },
  });
  const inner = new URL(await application.start());

  // Below a path and with a forged Host, so that a link made from a request would lead nowhere.
  const proxy = createServer((incoming, outgoing) => {
    const entry = { method: incoming.method, url: incoming.url, headers: incoming.headers };
    requests.push(entry);
    const path = incoming.url.startsWith('/indexer/')
      ? incoming.url.slice('/indexer'.length)
      : '/404';
    const headers = {
      ...incoming.headers,
      host: 'forged.example',
      'x-forwarded-host': 'forged.example',
      'x-forwarded-for': incoming.socket.remoteAddress,
    };
    const upstream = forward(
      { host: inner.hostname, port: inner.port, method: incoming.method, path, headers },
      (response) => {
        entry.status = response.statusCode;
        entry.type = response.headers['content-type'];
        const chunks = [];
        response.on('data', (chunk) => void chunks.push(chunk));
        response.on('end', () => {
          entry.location = response.headers.location;
          answers.push(entry);
          entry.body = Buffer.concat(chunks).toString('latin1');
        });
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(port, '0.0.0.0', resolve));
  return {
    url: `http://${host}:${port}/indexer`,
    requests,
    answers,
    queries,
    log: () => log.join(''),
    async stop() {
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await application.stop();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const refuse = () => Promise.reject(new ProviderError('ACCESS_DENIED', 'There is no network'));
