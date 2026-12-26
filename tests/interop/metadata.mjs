/**
 * Stands in for the metadata services of Sonarr and Radarr, which would otherwise have to be asked for a work that
 * does not exist. It is an HTTPS proxy that ends every connection itself, so no request reaches the internet.
 * The applications are told to use it, and not to check its certificate, through their own settings.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SERIES = {
  tvdbId: 9900002,
  title: 'Harbour of Glass',
  slug: 'harbour-of-glass',
  status: 'Ended',
  overview: 'Invented for a test.',
  firstAired: '2020-02-03',
  runtime: 45,
  timeOfDay: { hours: 20, minutes: 0 },
  originalNetwork: 'Synthetic',
  network: 'Synthetic',
  genres: ['Drama'],
  contentRating: 'TV-G',
  rating: { count: 0, value: '0' },
  originalCountry: 'usa',
  originalLanguage: 'eng',
  language: 'eng',
  actors: [],
  malIds: [],
  aniListIds: [],
  images: [],
  seasons: [1, 2].map((seasonNumber) => ({ seasonNumber, images: [] })),
  episodes: [
    [1, 1],
    [1, 2],
    [2, 1],
  ].map(([season, number]) => ({
    tvdbShowId: 9900002,
    tvdbId: 9900000 + 100 * season + number,
    seasonNumber: season,
    episodeNumber: number,
    absoluteEpisodeNumber: 2 * (season - 1) + number,
    title: `Part ${season}.${number}`,
    airDate: `202${season - 1}-02-0${number + 2}`,
    airDateUtc: `202${season - 1}-02-0${number + 2}T20:00:00Z`,
    runtime: 45,
    overview: 'Invented for a test.',
  })),
};

export const MOVIE = {
  TmdbId: 990001,
  ImdbId: 'tt9900001',
  Title: 'The Paper Lighthouse',
  OriginalTitle: 'The Paper Lighthouse',
  TitleSlug: 'the-paper-lighthouse-990001',
  Overview: 'Invented for a test.',
  Runtime: 90,
  Year: 2021,
  InCinema: '2021-03-04T00:00:00Z',
  PhysicalRelease: '2021-06-04T00:00:00Z',
  DigitalRelease: '2021-05-04T00:00:00Z',
  Premier: '2021-03-04T00:00:00Z',
  Status: 'released',
  OriginalLanguage: 'en',
  Genres: ['Drama'],
  Keywords: [],
  Images: [],
  AlternativeTitles: [],
  Translations: [],
  Certifications: [],
  Recommendations: [],
  Credits: { Cast: [], Crew: [] },
  MovieRatings: {},
  Ratings: [{ Count: 0, Value: 0, Origin: 'Tmdb', Type: 'User' }],
  Popularity: 1,
};

function answer(host, path) {
  if (host === 'skyhook.sonarr.tv') {
    if (path.startsWith('/v1/tvdb/shows/')) return SERIES;
    if (path.startsWith('/v1/tvdb/search/')) return [SERIES];
  }
  if (host === 'api.radarr.video') {
    if (path.startsWith('/v1/movie/')) return MOVIE;
    if (path.startsWith('/v1/search')) return [MOVIE];
  }
  return undefined;
}

export async function startMetadata({ port }) {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-interop-tls-'));
  const at = (name) => join(directory, name);
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=synthetic -keyout ${at('key')} -out ${at('cert')}`.split(
      ' ',
    ),
    { stdio: 'ignore' },
  );
  const requests = [];
  const inner = createTlsServer({ key: readFileSync(at('key')), cert: readFileSync(at('cert')) });
  rmSync(directory, { recursive: true });
  inner.on('request', (request, response) => {
    const body = answer(request.headers.host, request.url);
    requests.push(
      `${body === undefined ? 404 : 200} ${request.method} ${request.headers.host}${request.url}`,
    );
    response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => inner.listen(0, '127.0.0.1', resolve));

  const sockets = new Set();
  const proxy = createServer((_request, response) => response.writeHead(403).end());
  proxy.on('connect', (_request, client, head) => {
    const upstream = connect(inner.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => sockets.delete(socket));
    }
  });
  await new Promise((resolve) => proxy.listen(port, '0.0.0.0', resolve));
  return {
    requests,
    async stop() {
      for (const socket of sockets) socket.destroy();
      inner.closeAllConnections();
      proxy.closeAllConnections();
      await Promise.all(
        [inner, proxy].map((server) => new Promise((resolve) => server.close(resolve))),
      );
    },
  };
}
