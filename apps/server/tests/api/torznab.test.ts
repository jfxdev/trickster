import { readFileSync } from 'node:fs';
import { createFakeClock } from '@trickstarr/provider-testing';
import { ProviderError, type SearchField, type SearchQuery } from '@trickstarr/sdk';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { API_KEY } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { torrentFileName } from '../../src/api/torznab/file-name.js';
import { filterFor } from '../../src/api/torznab/categories.js';
import type { FeedSettings } from '../../src/application/search/feed.js';
import { readWindow } from '../../src/api/torznab/window.js';
import { element } from '../../src/api/torznab/xml.js';
import { AppError } from '../../src/domain/errors.js';
import { createApiHarness, PUBLIC_URL, type FakeSource } from '../support/api.js';
import { fakeMagnet, fakeTorrent } from '../support/resolution.js';
import { hashOf, INFO, torrentOf } from '../support/torrent.js';
import { all, attributesOf, one, parseXml, type XmlNode } from '../support/xml.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
const itemsOf = (body: string): readonly XmlNode[] => all(one(parseXml(body), 'channel'), 'item');
const titlesOf = (body: string) => itemsOf(body).map((item) => one(item, 'title')?.text);
const errorOf = (body: string) => {
  const { name, attributes } = parseXml(body);
  return name === 'error' ? Number(attributes['code']) : undefined;
};
/** Links contain the public URL, which the test server does not listen on. */
const pathOf = (item: XmlNode | undefined) => one(item, 'link')?.text.replace(PUBLIC_URL, '') ?? '';

/** Remembers the queries it got. */
function recording(source: FakeSource): FakeSource & { readonly queries: SearchQuery[] } {
  const queries: SearchQuery[] = [];
  return {
    ...source,
    queries,
    find: (query, context) => {
      queries.push(query);
      return source.find?.(query, context) ?? { items: [] };
    },
  };
}

const metadata = (name: string, attributes = {}, releaseDate: string | null = null) => ({
  name,
  description: null,
  bio: null,
  releaseDate,
  attributes,
});
const episode = fakeRelease('tv:1', {
  category: 'series',
  metadata: {
    ...metadata('Harbour & Glass < S01E02', {
      season: 1,
      episode: 2,
      year: 2020,
      imdbId: 'tt0000001',
      tmdbId: 42,
      genres: ['Drama'],
      languages: ['pt-BR', 'en'],
      artworkUrl: 'https://images.example/hunter2.png',
      'tv.internal': 'hunter2',
    }),
    description: 'A "quoted" line',
    releaseDate: '2020-02-03',
  },
  infoHash: 'a'.repeat(40),
  sizeBytes: 1_500_000_000,
  seeders: 0,
});
const searching = (searchFields: SearchField[]) => ({
  transports: ['http' as const],
  pagination: { mode: 'none' as const },
  searchFields,
});
const sources: readonly FakeSource[] = [
  {
    id: 'films',
    categories: ['movie'],
    capabilities: searching(['year']),
    find: () => ({ items: [fakeRelease('films:1', { metadata: metadata('Reel') })] }),
  },
  {
    id: 'tv',
    categories: ['series'],
    capabilities: searching(['season', 'episode']),
    find: () => ({ items: [episode] }),
  },
  {
    id: 'games',
    categories: ['game'],
    find: () => ({
      items: ['PC', 'Example Console', undefined].map((platform) =>
        fakeRelease(`games:${String(platform?.length)}`, {
          category: 'game',
          metadata: metadata(`Maze ${platform ?? '?'}`, platform === undefined ? {} : { platform }),
        }),
      ),
    }),
  },
];

describe('capabilities', () => {
  it('match the fixture when every category is available', async () => {
    const { get } = await start({ sources });
    const response = await get('/torznab/api?t=caps');
    expect(response.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(parseXml(response.body)).toEqual(parseXml(fixture('caps.xml')));
  });

  it('name only what an enabled provider can do', async () => {
    const { get } = await start({
      sources: [{ id: 'films' }, { id: 'tv', categories: ['series'], enabled: false }],
    });
    const caps = parseXml((await get('/torznab/api?t=caps')).body);
    const available = (name: string) => one(caps, 'searching', name)?.attributes['available'];
    expect([available('search'), available('movie-search'), available('tv-search')]).toEqual([
      'yes',
      'yes',
      'no',
    ]);
    const ids = all(one(caps, 'categories'), 'category').map(({ attributes }) => attributes['id']);
    expect(ids).toEqual(['2000']);
    expect(errorOf((await get('/torznab/api?t=tvsearch&q=x')).body)).toBe(203);
  });
});

describe('feeds', () => {
  it('match the fixture', async () => {
    const { get } = await start({ sources, clock: createFakeClock(Date.UTC(2026, 0, 2, 3, 4, 5)) });
    const response = await get('/torznab/api?t=tvsearch&q=harbour');
    expect(response.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
    // IDs are different every time, everything else is not.
    const stable = response.body.replaceAll(
      /release=[\w-]+&amp;signature=[0-9a-f]{64}/g,
      'release=ID&amp;signature=SIGNATURE',
    );
    expect(parseXml(stable)).toEqual(parseXml(fixture('tvsearch.xml')));
    for (const hidden of ['hunter2', 'tv:1', API_KEY, 'a'.repeat(40)]) {
      expect(response.body).not.toContain(hidden);
    }
  });

  it('use the GUID of the REST API, and the time of the answer for unknown dates', async () => {
    const now = Date.UTC(2026, 0, 2, 3, 4, 5);
    const { get, post } = await start({ sources, clock: createFakeClock(now) });
    const query = { category: 'movie', title: 'reel' };
    const rest = await post('/api/v1/search', { query });
    const [item] = itemsOf((await get('/torznab/api?t=movie&q=reel')).body);
    expect(one(item, 'guid')?.text).toBe(rest.json<{ items: { guid: string }[] }>().items[0]?.guid);
    expect(one(item, 'pubDate')?.text).toBe('Fri, 02 Jan 2026 03:04:05 GMT');
    expect(one(item, 'enclosure')?.attributes).toMatchObject({ length: '0' });
    expect(attributesOf(item)).toEqual({ category: ['2000'] });
  });

  it('state an info hash only once this service has verified it', async () => {
    const { get } = await start({
      sources: [
        {
          id: 'one',
          find: () => ({ items: [fakeRelease('one:1', { infoHash: hashOf('sha1', INFO.v1) })] }),
          get: () => fakeTorrent(torrentOf(INFO.v1)),
        },
      ],
    });
    const search = async () => itemsOf((await get('/torznab/api?t=search&q=reel')).body)[0];
    const first = await search();
    expect(attributesOf(first)['infohash']).toBeUndefined();
    expect((await get(pathOf(first), {})).statusCode).toBe(200);
    const second = await search();
    expect(attributesOf(second)['infohash']).toEqual([hashOf('sha1', INFO.v1)]);
    expect(one(second, 'guid')?.text).toBe(one(first, 'guid')?.text);
  });
});

/** As the usual applications ask, by what is publicly documented about them. No recordings. */
describe('requests of common clients', () => {
  const ask = async (parameters: string, feed?: Partial<FeedSettings>) => {
    const queried = sources.map(recording);
    const settings = feed === undefined ? {} : { torznab: { feed } };
    const { get } = await start({ sources: queried, settings });
    const response = await get(`/torznab/api?${parameters}&apikey=${API_KEY}`, {});
    return { response, queries: queried.flatMap(({ queries }) => queries) };
  };

  it.each([
    [
      'an episode',
      't=tvsearch&cat=5030,5040&extended=1&offset=0&limit=100&q=Harbour%20Glass&season=1&ep=2',
      [{ category: 'series', title: 'Harbour Glass', season: 1, episode: 2, year: null }],
    ],
    [
      'a season',
      't=tvsearch&cat=5000&q=Harbour+Glass&season=S01',
      [{ category: 'series', title: 'Harbour Glass', season: 1, episode: null }],
    ],
    [
      'an episode with letters',
      't=TVSEARCH&q=harbour&season=S01&ep=E02',
      [{ season: 1, episode: 2 }],
    ],
    [
      'a movie of a year',
      't=movie&cat=2000,2040&q=Reel&year=2021&imdbid=tt0000001',
      [{ category: 'movie', title: 'Reel', year: 2021 }],
    ],
    [
      'everything',
      't=search&q=x',
      [{ category: 'movie' }, { category: 'series' }, { category: 'game' }],
    ],
    ['one category', 't=search&q=x&cat=2000', [{ category: 'movie' }]],
    ['games for PC', 't=search&q=x&cat=4050', [{ category: 'game' }]],
    [
      'a movie as Radarr does, with the year behind the title',
      't=search&cat=2000,2010&q=Paper%20Lighthouse%202021',
      [
        { category: 'movie', title: 'Paper Lighthouse', year: 2021 },
        { category: 'movie', title: 'Paper Lighthouse 2021', year: null },
      ],
    ],
    [
      'a movie with a year in its title',
      't=movie&q=Lighthouse%201984%20(2021)',
      [{ title: 'Lighthouse 1984', year: 2021 }, { title: 'Lighthouse 1984 (2021)' }],
    ],
    ['a movie named like a year', 't=movie&q=1984', [{ title: '1984', year: null }]],
    ['a movie with two years', 't=movie&q=x%201984&year=2021', [{ title: 'x 1984', year: 2021 }]],
    [
      'a series with a year',
      't=tvsearch&q=Harbour%202005',
      [{ title: 'Harbour 2005', year: null }],
    ],
  ])('asks for %s', async (_name, parameters, expected) => {
    const { response, queries } = await ask(parameters);
    expect(response.statusCode).toBe(200);
    expect(queries).toMatchObject(expected);
  });

  it.each([
    ['what is new in a category nobody has', 't=search&cat=3000'],
    ['a category nobody has', 't=search&q=x&cat=3000,7020'],
    ['categories of another function', 't=movie&q=x&cat=5000'],
    ['a distant offset', 't=search&q=x&offset=500'],
  ])('answers %s with a valid empty feed, without asking a source', async (_name, parameters) => {
    const { response, queries } = await ask(parameters);
    expect(response.statusCode).toBe(200);
    expect(itemsOf(response.body)).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('answers what is new with what the titles of the operator find', async () => {
    const feed = { movie: ['Reel', 'Coil'], series: ['Harbour'] };
    const all = await ask('t=search&extended=1', feed);
    // Both titles find the same movie, which is listed once.
    expect(titlesOf(all.response.body).sort()).toEqual(['Harbour & Glass < S01E02', 'Reel']);
    expect(all.queries.map(({ title }) => title)).toEqual(['Reel', 'Coil', 'Harbour']);
    const series = await ask('t=tvsearch&cat=5030,5040&extended=1&offset=0&limit=100', feed);
    expect(series.queries).toMatchObject([{ category: 'series', title: 'Harbour', season: null }]);
    // Not an error: a client that asks regularly would stop using the indexer.
    const games = await ask('t=search&cat=4050', feed);
    expect([games.response.statusCode, titlesOf(games.response.body)]).toEqual([200, []]);
  });

  it('says what to configure when nothing stands in for what is new', async () => {
    const { response, queries } = await ask('t=tvsearch&cat=5030,5040&extended=1');
    // Applications show the description only with this status.
    expect(response.statusCode).toBe(200);
    expect(errorOf(response.body)).toBe(203);
    expect(response.body).toContain('torznab.feed');
    expect(queries).toEqual([]);
  });

  it('leaves out games that are known to be for another platform', async () => {
    const { response } = await ask('t=search&q=x&cat=4050');
    expect(titlesOf(response.body).sort()).toEqual(['Maze ?', 'Maze PC']);
    const consoles = await ask('t=search&q=x&cat=1000');
    expect(titlesOf(consoles.response.body).sort()).toEqual(['Maze ?', 'Maze Example Console']);
    expect(
      itemsOf(consoles.response.body).map((item) => attributesOf(item)['category']?.[0]),
    ).toEqual(expect.arrayContaining(['1000', '100000']));
  });

  it.each([
    ['', 200, 400],
    ['t=', 200, 400],
    ['t=music&q=x', 202, 400],
    ['t=constructor&q=x', 202, 400],
    ['t=details&id=x', 202, 400],
    ['t=movie&imdbid=tt0000001', 200, 400],
    ['t=tvsearch&season=1&ep=2', 200, 400],
    ['t=tvsearch&q=x&season=2024&ep=05/13', 201, 400],
    ['t=tvsearch&q=x&season=one', 201, 400],
    ['t=search&q=x&limit=0', 201, 400],
    ['t=search&q=x&limit=-1', 201, 400],
    ['t=search&q=x&offset=1e3', 201, 400],
    ['t=search&q=x&cat=a', 201, 400],
    ['t=search&q=x&q=y', 201, 400],
    ['t=search&q=x&o=json', 201, 400],
    [`t=search&q=${'x'.repeat(500)}`, 201, 400],
    [`t=movie&q=x&year=99999`, 201, 400],
  ])('refuses %s with code %i', async (parameters, code, status) => {
    const { response, queries } = await ask(parameters);
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/xml');
    expect(errorOf(response.body)).toBe(code);
    expect(queries).toEqual([]);
  });

  it('answers without a valid key with code 100', async () => {
    const { get } = await start({ sources });
    const response = await get('/torznab/api?t=caps&apikey=wrong', {});
    expect(response.statusCode).toBe(401);
    expect(errorOf(response.body)).toBe(100);
  });
});

describe('offset and limit', () => {
  const many = (id: string, total: number, size = 40): FakeSource & { queries: SearchQuery[] } =>
    recording({
      id,
      capabilities: {
        transports: ['http'],
        pagination: { mode: 'cursor', maxPageSize: size },
        searchFields: [],
      },
      find: ({ cursor }) => {
        const from = Number(cursor ?? 0);
        const count = Math.min(size, total - from);
        const items = Array.from({ length: count }, (_, index) =>
          fakeRelease(`${id}-${String(from + index).padStart(3, '0')}`),
        );
        return { items, ...(from + size < total ? { nextCursor: String(from + size) } : {}) };
      },
    });
  const feed = async (get: Awaited<ReturnType<typeof start>>['get'], parameters: string) => {
    const response = await get(`/torznab/api?t=movie&q=x&${parameters}`);
    const channel = one(parseXml(response.body), 'channel');
    return {
      titles: titlesOf(response.body),
      total: one(channel, 'newznab:response')?.attributes['total'],
    };
  };

  it('cut consecutive windows out of the same results', async () => {
    const source = many('one', 250);
    const { get } = await start({ sources: [source] });
    const pages = [];
    for (const offset of [0, 100, 200, 300]) {
      pages.push(await feed(get, `offset=${String(offset)}&limit=100`));
    }
    expect(pages.map(({ titles }) => titles.length)).toEqual([100, 100, 50, 0]);
    expect(new Set(pages.flatMap(({ titles }) => titles)).size).toBe(250);
    // The total is not known before the end, and then it is not made up.
    expect(pages.map(({ total }) => total)).toEqual([undefined, undefined, '250', '250']);
    // Later windows start again from the beginning, but from the cache.
    expect(source.queries.length).toBeLessThanOrEqual(7);
  });

  it('are bounded however much there is', async () => {
    const source = many('one', 100_000, 1);
    const { get } = await start({ sources: [source] });
    const { titles, total } = await feed(get, 'offset=0&limit=100000');
    expect(titles.length).toBeLessThanOrEqual(100);
    expect(total).toBeUndefined();
  });
});

describe('GUIDs', () => {
  it('survive a restart and a new version of the provider, but the old links do not', async () => {
    const guidAndLink = async (version: string, find: FakeSource['find']) => {
      const { get } = await start({ sources: [{ id: 'one', version, ...(find && { find }) }] });
      const [item] = itemsOf((await get('/torznab/api?t=movie&q=reel')).body);
      return { get, guid: one(item, 'guid')?.text, link: pathOf(item) };
    };
    const find = () => ({ items: [fakeRelease('one:1')] });
    const before = await guidAndLink('1.0.0', find);
    await stop();
    const after = await guidAndLink('1.1.0', find);
    expect(before.guid).toBeDefined();
    expect(after.guid).toBe(before.guid);
    expect(after.link).not.toBe(before.link);
    const old = await after.get(before.link, {});
    expect([old.statusCode, errorOf(old.body)]).toEqual([410, 300]);
    expect((await after.get(after.link, {})).statusCode).toBe(302);
  });
});

describe('sources that fail', () => {
  const broken: FakeSource = {
    id: 'broken',
    find: () => {
      throw new ProviderError('UNAVAILABLE', 'raw hunter2 text');
    },
  };

  it('do not hide what the others found, but the total is unknown', async () => {
    const { get } = await start({ sources: [broken, ...sources] });
    const { body } = await get('/torznab/api?t=movie&q=reel');
    expect(titlesOf(body)).toEqual(['Reel']);
    expect(one(parseXml(body), 'channel', 'newznab:response')).toBeUndefined();
  });

  it('are an error when nobody has answered, because an empty feed would say something else', async () => {
    const { get } = await start({ sources: [broken] });
    const response = await get('/torznab/api?t=movie&q=reel');
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('60');
    expect(errorOf(response.body)).toBe(900);
    expect(response.body).not.toContain('hunter2');
  });

  it('do not hold back what was found before the time was up', async () => {
    const { get } = await start({
      sources: [
        ...sources.slice(0, 1),
        { id: 'slow', categories: ['series'], find: () => new Promise(() => undefined) },
      ],
      settings: { search: { deadlineMs: 1000 } },
    });
    const { body } = await get('/torznab/api?t=search&q=reel');
    expect(titlesOf(body)).toEqual(['Reel']);
    expect(one(parseXml(body), 'channel', 'newznab:response')).toBeUndefined();
  });

  const request = {
    queries: [{ category: 'movie', title: 'x' }] as const,
    filter: filterFor([]),
    offset: 0,
    limit: 100,
  };
  /** Ends only when it is told to, as a search does. */
  const search: Parameters<typeof readWindow>[1]['search'] = {
    search: (_request, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new AppError('CANCELLED', 'Cancelled'));
        });
      }),
  };

  it('end with 504 if the whole request takes too long', async () => {
    const { signal } = new AbortController();
    await expect(
      readWindow(request, { search }, { deadlineMs: 20, maxResults: 500 }, signal),
    ).rejects.toMatchObject({ status: 504, code: 900 });
  });

  it('are not blamed when the client has gone', async () => {
    const client = new AbortController();
    const window = readWindow(
      request,
      { search },
      { deadlineMs: 60_000, maxResults: 500 },
      client.signal,
    );
    client.abort();
    await expect(window).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('links', () => {
  async function linkOf(get: FakeSource['get'], options: { clock?: { now: () => number } } = {}) {
    const started = await start({
      sources: [
        { id: 'one', find: () => ({ items: [fakeRelease('one:1')] }), ...(get && { get }) },
      ],
      ...options,
    });
    const [item] = itemsOf((await started.get('/torznab/api?t=search&q=reel')).body);
    expect(one(item, 'enclosure')?.attributes['url']).toBe(one(item, 'link')?.text);
    expect(one(item, 'link')?.text).not.toContain(API_KEY);
    return { ...started, link: pathOf(item) };
  }

  it('return torrent metadata as a file with a harmless name', async () => {
    const bytes = torrentOf(INFO.v1);
    const { get, link, logs } = await linkOf(() =>
      fakeTorrent(bytes, { metadata: metadata('../Ação"; x="\u202Egpj.exe') }),
    );
    const response = await get(link, {});
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      'content-type': 'application/x-bittorrent',
      'content-disposition': 'attachment; filename="Acao.x.gpj.exe.torrent"',
      'content-length': String(bytes.length),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    expect(response.rawPayload.equals(bytes)).toBe(true);
    expect(logs.text()).toContain('"route":"/torznab/download"');
    for (const secret of ['hunter2', 'signature', link]) expect(logs.text()).not.toContain(secret);
  });

  it('redirect to a magnet link, and to nothing else', async () => {
    const name = encodeURIComponent('Ação\r\nSet-Cookie: x=1');
    const uri = `magnet:?xt=urn:btih:${'a'.repeat(40)}&dn=${name}`;
    const { get, link } = await linkOf(() => fakeMagnet({ uri }));
    const response = await get(link, {});
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toMatch(/^magnet:\?xt=urn:btih:a{40}[\x21-\x7E]*$/);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toBe('');
  });

  it('work for one release only, and count wrong signatures as failed attempts', async () => {
    const { get, link } = await linkOf(undefined, { clock: createFakeClock() });
    const query = new URLSearchParams(link.split('?')[1]);
    const [release = '', signature = ''] = [query.get('release'), query.get('signature')].map(
      String,
    );
    const download = (id: string, by: string) =>
      get(`/torznab/download?release=${id}&signature=${by}`, {});
    expect((await get('/torznab/download', {})).statusCode).toBe(401);
    expect((await get(link, { 'x-api-key': API_KEY })).statusCode).toBe(302);
    // Not even the API key replaces the signature.
    const unsigned = await get(`/torznab/download?release=${release}`, { 'x-api-key': API_KEY });
    expect(unsigned.statusCode).toBe(401);
    for (const [id, by] of [
      [release, 'f'.repeat(64)],
      [`${release}x`, signature],
      [release, ''],
      [release, `${signature}&signature=${signature}`],
      ['x'.repeat(5000), signature],
    ] as const) {
      const response = await download(id, by);
      expect(response.statusCode).toBe(401);
      expect(errorOf(response.body)).toBe(100);
    }
    for (let count = 0; count < 5; count += 1) await download('x', 'y');
    expect((await get(link, {})).statusCode).toBe(429);
  });

  it('expire together with the ID they contain', async () => {
    const clock = createFakeClock(Date.now());
    const { get, link } = await linkOf(undefined, { clock });
    clock.advance(7 * 24 * 3_600_000);
    const response = await get(link, {});
    expect(response.statusCode).toBe(410);
    expect(errorOf(response.body)).toBe(300);
  });

  it('hide why a source has failed', async () => {
    const { get, link } = await linkOf(() => {
      throw new ProviderError('ACCESS_DENIED', 'raw hunter2 text');
    });
    const response = await get(link, {});
    expect(response.statusCode).toBe(502);
    expect(errorOf(response.body)).toBe(900);
    expect(response.body).not.toContain('hunter2');
  });

  it('do not exist as HEAD, which clients send to look around', async () => {
    const { app, link } = await linkOf(undefined);
    expect((await app.inject({ method: 'HEAD', url: link })).statusCode).toBe(404);
  });
});

describe('writing', () => {
  it('escapes everything that comes from outside and drops what XML cannot contain', () => {
    const hostile = `<a b="c">&'\u0000\u0008\uFFFE\uD800]]>\n\t\u{1F600}`;
    const node = parseXml(element('x', { y: hostile }, hostile).text);
    const clean = `<a b="c">&']]>\n\t\u{1F600}`;
    expect(node.text).toBe(clean);
    expect(node.attributes['y']).toBe(clean);
    expect(node.children).toEqual([]);
  });

  it.each([
    ['Reel (2021) [1080p]', 'Reel.2021.1080p.torrent'],
    ['../../etc/passwd', 'etc.passwd.torrent'],
    ['a\r\nSet-Cookie: x', 'a.Set-Cookie.x.torrent'],
    ['映画', 'release.torrent'],
    ['', 'release.torrent'],
    ['x'.repeat(500), `${'x'.repeat(100)}.torrent`],
  ])('names a file for %j', (name, expected) => {
    expect(torrentFileName(name)).toBe(expected);
  });
});
