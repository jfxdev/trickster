/**
 * Checks Trickstarr with the real Prowlarr, Sonarr and Radarr: registration, searches, downloads and what a restart
 * leaves. Usage, after `pnpm build` and with a Docker daemon on this machine:
 *
 *   node scripts/interop.mjs [evidence.json]
 *
 * The images come from Docker Hub. After that nothing needs the internet: the applications are in a network without
 * a way out, and all works and sources are invented. Not a part of `pnpm test`, because it needs about 2 GB.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { MOVIE, SERIES, startMetadata } from '../tests/interop/metadata.mjs';
import {
  LONG_SEASON,
  startTrickstarr,
  torrentOf,
  TRACKER_SECRET,
} from '../tests/interop/trickstarr.mjs';

/** Pinned, because an answer that suits one version says nothing about another. */
const IMAGES = {
  prowlarr:
    'linuxserver/prowlarr@sha256:e89b1e7cabe90c1764742170febaaf01bb8feb2e59c1bbcdb76a3db20fd33c3f',
  sonarr:
    'linuxserver/sonarr@sha256:cc6192b35a9e29b784f7ea5f5d0aed048efbecc31289283c502814c51cb56ec7',
  radarr:
    'linuxserver/radarr@sha256:70ac2568d013c5dbdd19c4d44096aa21bf6bd4f72df1c0acbb5a032074b3ca3d',
};
const NETWORK = 'trickstarr-interop';
const HOST = '172.30.77.1';
const PORTS = { trickstarr: 8099, metadata: 8098 };
const APP_KEY = '0123456789abcdef0123456789abcdef';
const API_KEY = 'interop-key-0f9d2b7c4e1a8c6f5b3d9a2e7c4f1b8d';
const PASSWORD = 'interop-password-correct-horse-battery';
const FEED = { movie: [MOVIE.Title], series: [SERIES.title] };

const docker = (...parameters) =>
  execFileSync('docker', parameters, { maxBuffer: 2 ** 26, stdio: ['ignore', 'pipe', 'pipe'] });
const containerOf = (name) => `${NETWORK}-${name}`;

/** One of the applications, by its own API. */
class Application {
  constructor(name, address, port, version, lookup) {
    this.name = name;
    this.url = `http://${address}:${port}`;
    this.api = `${this.url}/api/${version}`;
    this.container = containerOf(name);
    const variable = `${name.toUpperCase()}__AUTH__APIKEY=${APP_KEY}`;
    // Their lookup of names has to succeed, although a proxy answers in place of these hosts.
    const known = lookup === undefined ? [] : ['--add-host', `${lookup}:127.0.0.1`];
    docker(
      ...['run', '--detach', '--name', this.container, '--network', NETWORK, '--ip', address],
      ...['--env', 'PUID=1000', '--env', 'PGID=1000', '--env', variable, ...known, IMAGES[name]],
    );
  }

  async send(path, method = 'GET', body = undefined) {
    const response = await fetch(this.api + path, {
      method,
      headers: { 'x-api-key': APP_KEY, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    return { status: response.status, text, body: text === '' ? undefined : JSON.parse(text) };
  }

  async call(...request) {
    const { status, text, body } = await this.send(...request);
    if (status > 299) throw new Error(`${this.name} ${request[0]}: ${status} ${text}`);
    return body;
  }

  async ready() {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const response = await fetch(`${this.url}/ping`).catch(() => undefined);
      if (response?.ok) return (await this.call('/system/status')).version;
      await sleep(500);
    }
    throw new Error(`${this.name} did not start`);
  }

  async command(name, values = {}) {
    let { id, status } = await this.call('/command', 'POST', { name, ...values });
    for (let attempt = 0; attempt < 120 && status !== 'completed'; attempt += 1) {
      if (status === 'failed') break;
      await sleep(500);
      ({ status } = await this.call(`/command/${id}`));
    }
    return status;
  }

  async template(kind, matches, values) {
    const template = (await this.call(`/${kind}/schema`)).find(matches);
    for (const field of template.fields) {
      if (Object.hasOwn(values, field.name)) field.value = values[field.name];
    }
    return template;
  }

  run(...command) {
    return docker('exec', '--user', '1000', this.container, ...command);
  }

  log() {
    return this.run('tail', '-n', '40', `/config/logs/${this.name}.txt`).toString();
  }

  filesIn(directory) {
    const names = this.run('ls', '-1', directory).toString().split('\n').filter(Boolean).sort();
    return new Map(names.map((name) => [name, this.run('cat', `${directory}/${name}`)]));
  }
}

const evidence = { versions: {}, images: IMAGES, checks: [], requests: [] };
function check(name, passed, detail) {
  evidence.checks.push({ name, passed, ...(passed ? {} : { detail }) });
  console.log(`${passed ? 'ok    ' : 'FAILED'} ${name}`);
  if (!passed) console.log(detail);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function indexerFor(application, apiKey = API_KEY) {
  const isProwlarr = application.name === 'prowlarr';
  const template = await application.template(
    'indexer',
    ({ name, implementation }) =>
      isProwlarr ? name === 'Generic Torznab' : implementation === 'Torznab',
    { baseUrl: `http://${HOST}:${PORTS.trickstarr}/indexer/torznab`, apiPath: '/api', apiKey },
  );
  return {
    ...template,
    name: 'Trickstarr',
    ...(isProwlarr
      ? { appProfileId: 1 }
      : { enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true }),
  };
}

/** Everything but the indexer that Sonarr and Radarr need to look for something. */
async function prepare(application) {
  application.run('mkdir', '-p', '/config/library', '/config/watch', '/config/torrents');
  const host = await application.call('/config/host');
  await application.call(`/config/host/${host.id}`, 'PUT', {
    ...host,
    proxyEnabled: true,
    proxyType: 'http',
    proxyHostname: HOST,
    proxyPort: PORTS.metadata,
    proxyUsername: '',
    proxyPassword: '',
    proxyBypassFilter: `${HOST},172.30.77.10`,
    certificateValidation: 'disabled',
  });
  await application.call('/rootfolder', 'POST', { path: '/config/library' });
  const client = await application.template(
    'downloadclient',
    ({ implementation }) => implementation === 'TorrentBlackhole',
    {
      torrentFolder: '/config/torrents',
      watchFolder: '/config/watch',
      saveMagnetFiles: true,
      magnetFileExtension: '.magnet',
    },
  );
  await application.call('/downloadclient', 'POST', { ...client, enable: true, name: 'Folder' });
}

const LIBRARY = { qualityProfileId: 1, rootFolderPath: '/config/library', monitored: true };
/** What the applications have asked for since the last call. */
const asked = (trickstarr) =>
  trickstarr.requests.splice(0).map(({ status, url }) => ({
    status,
    query: Object.fromEntries(new URL(url, 'http://x').searchParams),
  }));
const summaryOf = ({ method, status, url, headers }) =>
  `${headers['user-agent']} | ${method} ${url.replaceAll(/(apikey|release|signature)=[^&]+/g, '$1=…')} | ${status}`;

async function checkGrabs(application, releases, films) {
  const rss = await application.command('RssSync');
  check(`${application.name}: RSS sync takes a wanted release`, rss === 'completed', rss);
  await sleep(2000);
  const automatic = [...application.filesIn('/config/torrents').keys()];
  check(`${application.name}: RSS sync has saved a file`, automatic.length > 0, application.log());
  application.run('sh', '-c', 'rm -f /config/torrents/*');

  const [torrent, magnet] = films;
  for (const name of films) {
    const { guid, indexerId } = releases.find(({ title }) => title === name);
    const { status, text } = await application.send('/release', 'POST', { guid, indexerId });
    check(`${application.name}: grabs ${name}`, status === 200, text);
  }
  const files = application.filesIn('/config/torrents');
  const expected = torrentOf(torrent);
  check(
    `${application.name}: gets the torrent metadata unchanged`,
    files.get(`${torrent}.torrent`)?.equals(expected.bytes) === true,
    [...files.keys()],
  );
  check(
    `${application.name}: gets the magnet link`,
    files.get(`${magnet}.magnet`)?.includes(`urn:btih:${torrentOf(magnet).infoHash}`) === true,
    [...files.keys()],
  );
}

async function main() {
  const options = {
    host: HOST,
    port: PORTS.trickstarr,
    apiKey: API_KEY,
    password: PASSWORD,
  };
  docker('network', 'create', '--internal', '--subnet', '172.30.77.0/24', NETWORK);
  const metadata = await startMetadata({ port: PORTS.metadata });
  let trickstarr;
  const closing = [];
  try {
    const prowlarr = new Application('prowlarr', '172.30.77.10', 9696, 'v1');
    const sonarr = new Application('sonarr', '172.30.77.11', 8989, 'v3', 'skyhook.sonarr.tv');
    const radarr = new Application('radarr', '172.30.77.12', 7878, 'v3', 'api.radarr.video');
    const all = [prowlarr, sonarr, radarr];
    for (const application of all) evidence.versions[application.name] = await application.ready();
    console.log(evidence.versions);

    console.log('\nRegistration');
    trickstarr = await startTrickstarr(options);
    for (const application of all) {
      const { status, text } = await application.send(
        '/indexer/test',
        'POST',
        await indexerFor(application),
      );
      check(
        `${application.name}: refuses a server without torznab.feed, and says why`,
        status === 400 && text.includes('until torznab.feed is set'),
        text,
      );
    }
    closing.push(trickstarr);
    await trickstarr.stop();
    trickstarr = await startTrickstarr({ ...options, feed: FEED });
    for (const application of all) {
      asked(trickstarr);
      const { status, text } = await application.send(
        '/indexer/test',
        'POST',
        await indexerFor(application, PASSWORD),
      );
      const statuses = asked(trickstarr).map((request) => request.status);
      check(
        `${application.name}: is refused with the operator password as API key`,
        status === 400 && statuses.length > 0 && statuses.every((one) => one === 401),
        [statuses, text],
      );
    }
    for (const application of all) {
      const { status, text, body } = await application.send(
        '/indexer',
        'POST',
        await indexerFor(application),
      );
      check(`${application.name}: registers the indexer`, status === 201, text);
      if (application === prowlarr) {
        const { tvSearchParams, movieSearchParams, categories } = body.capabilities;
        check(
          'prowlarr: reads no search by identifiers from the capabilities',
          same(tvSearchParams, ['q', 'season', 'ep', 'year']) &&
            same(movieSearchParams, ['q', 'year']),
          { tvSearchParams, movieSearchParams },
        );
        const ids = categories.map(({ id }) => id).filter((id) => id < 100_000);
        // It adds numbers of its own above these.
        check('prowlarr: reads the categories', same(ids, [2000, 5000]), ids);
      }
    }

    for (const application of [sonarr, radarr]) await prepare(application);
    const [found] = await sonarr.call(`/series/lookup?term=tvdb:${SERIES.tvdbId}`);
    const series = await sonarr.call('/series', 'POST', {
      ...found,
      ...LIBRARY,
      // Else no season is monitored, and nothing new is wanted.
      addOptions: { monitor: 'all' },
    });
    const film = await radarr.call(`/movie/lookup/tmdb?tmdbId=${MOVIE.TmdbId}`);
    const movie = await radarr.call('/movie', 'POST', {
      ...film,
      ...LIBRARY,
      minimumAvailability: 'announced',
    });
    let episodes = [];
    while (episodes.length < SERIES.episodes.length) {
      await sleep(500);
      episodes = await sonarr.call(`/episode?seriesId=${series.id}`);
    }

    const searches = async () => {
      const [first] = episodes.filter(({ seasonNumber }) => seasonNumber === 1);
      asked(trickstarr);
      const episode = await sonarr.call(`/release?episodeId=${first.id}`);
      const [query] = asked(trickstarr).map((request) => request.query);
      check(
        'sonarr: searches an episode',
        query.t === 'tvsearch' && query.season === '1' && query.ep === '1',
        query,
      );
      check(
        'sonarr: accepts the episode',
        episode.some(({ title, approved }) => title.includes('S01E01') && approved),
        episode,
      );
      const season = await sonarr.call(`/release?seriesId=${series.id}&seasonNumber=1`);
      check(
        'sonarr: accepts both episodes and the season',
        season.length === 3 && season.every(({ approved }) => approved),
        season,
      );
      asked(trickstarr);
      const films = await radarr.call(`/release?movieId=${movie.id}`);
      const texts = asked(trickstarr).map((request) => request.query.q);
      check(
        'radarr: searches the movie with the year in the text',
        same(texts, ['Paper Lighthouse 2021']),
        texts,
      );
      check(
        'radarr: accepts both releases of the movie',
        films.length === 2 && films.every(({ approved }) => approved),
        films,
      );
      const through = await prowlarr.call('/search?query=paper%20lighthouse&type=search');
      check('prowlarr: finds both releases', through.length === 2, through);
      const guids = [season, films, through].map((releases) =>
        releases.map(({ title, guid }) => `${title} ${guid}`).sort(),
      );
      return { season, films, through, guids };
    };

    console.log('\nSearches');
    const before = await searches();
    check(
      'sonarr: gets size, seeders and quality',
      before.season.every(
        ({ size, seeders, quality }) =>
          size === 734_003_200 && seeders === 5 && quality.quality.name === 'WEBDL-1080p',
      ),
      before.season,
    );
    check(
      'prowlarr: gets the IMDb number and the category',
      before.through.some(({ imdbId }) => imdbId === 9_900_001) &&
        before.through.every(({ categories }) => categories.some(({ id }) => id === 2000)),
      before.through,
    );
    check(
      'radarr and prowlarr: see the same GUIDs',
      before.guids[1].every((guid) => before.guids[2].includes(guid)),
      before.guids,
    );
    asked(trickstarr);
    const long = await sonarr.call(`/release?seriesId=${series.id}&seasonNumber=2`);
    const offsets = asked(trickstarr).map(({ query }) => query.offset);
    check(
      `sonarr: reads ${LONG_SEASON} releases in several pages`,
      new Set(long.map(({ guid }) => guid)).size === LONG_SEASON &&
        same(offsets.slice(0, 2), ['0', '100']),
      [long.length, offsets],
    );

    console.log('\nDownloads');
    await checkGrabs(sonarr, before.season, [
      'Harbour.of.Glass.S01E01.1080p.WEB-DL.H264-SYNTH',
      'Harbour.of.Glass.S01E02.1080p.WEB-DL.H264-SYNTH',
    ]);
    const films = [
      'The.Paper.Lighthouse.2021.1080p.WEB-DL.H264-SYNTH',
      'The.Paper.Lighthouse.2021.720p.WEB-DL.H264-SYNTH',
    ];
    await checkGrabs(radarr, before.films, films);
    const through = await Promise.all(
      films.map(async (name) => {
        const { downloadUrl } = before.through.find(({ title }) => title === name);
        const response = await fetch(downloadUrl, { redirect: 'manual' });
        return { response, bytes: Buffer.from(await response.arrayBuffer()) };
      }),
    );
    check(
      'prowlarr: passes on the torrent metadata unchanged',
      through[0].bytes.equals(torrentOf(films[0]).bytes),
      through[0].response.status,
    );
    const target = through[1].response.headers.get('location');
    check(
      'prowlarr: passes on the magnet link',
      target?.includes(torrentOf(films[1]).infoHash) === true,
      target,
    );

    console.log('\nThrough Prowlarr');
    for (const application of [sonarr, radarr]) {
      const [own] = await application.call('/indexer');
      await application.call(`/indexer/${own.id}`, 'DELETE');
      const target = await prowlarr.template(
        'applications',
        ({ implementation }) => implementation.toLowerCase() === application.name,
        { prowlarrUrl: prowlarr.url, baseUrl: application.url, apiKey: APP_KEY },
      );
      await prowlarr.call('/applications', 'POST', {
        ...target,
        name: application.name,
        syncLevel: 'fullSync',
      });
    }
    await prowlarr.command('ApplicationIndexerSync', { forceSync: true });
    for (const [application, path] of [
      [sonarr, `/release?seriesId=${series.id}&seasonNumber=1`],
      [radarr, `/release?movieId=${movie.id}`],
    ]) {
      const names = (await application.call('/indexer')).map(({ name }) => name);
      check(
        `${application.name}: is given the indexer`,
        same(names, ['Trickstarr (Prowlarr)']),
        names,
      );
      const releases = await application.call(path);
      const index = application === sonarr ? 0 : 1;
      check(
        `${application.name}: finds the same releases`,
        releases.length === before.guids[index].length &&
          releases.every(({ approved }) => approved),
        releases,
      );
    }

    console.log('\nRestart with a new version of the providers');
    const links = trickstarr.requests
      .splice(0)
      .flatMap(({ body = '' }) => body.match(/http[^"<]+torznab\/download[^"<]+/g) ?? [])
      .map((link) => link.replaceAll('&amp;', '&'));
    closing.push(trickstarr);
    await trickstarr.stop();
    trickstarr = await startTrickstarr({ ...options, feed: FEED, version: '1.1.0' });
    const old = await fetch(links[0], { redirect: 'manual' });
    check('an old link is refused with 410', old.status === 410, old.status);
    const again = await prowlarr.call('/search?query=paper%20lighthouse&type=search');
    check(
      'the GUIDs are the same',
      same(again.map(({ title, guid }) => `${title} ${guid}`).sort(), before.guids[2]),
      again,
    );
    closing.push(trickstarr);

    console.log('\nLeaks');
    const log = closing.map((server) => server.log()).join('');
    const answers = closing.flatMap((server) => server.answers);
    evidence.requests = [...new Set(answers.map(summaryOf))];
    const feeds = answers.filter(({ type = '' }) => type.includes('xml'));
    const secrets = { 'API key': API_KEY, password: PASSWORD, 'tracker secret': TRACKER_SECRET };
    for (const [name, secret] of Object.entries(secrets)) {
      check(`no ${name} in the log`, log.length > 0 && !log.includes(secret), 'found');
      const leaks = feeds.filter(({ body }) => body.includes(secret));
      check(
        `no ${name} in ${feeds.length} XML answers`,
        feeds.length > 0 && !leaks.length,
        leaks[0],
      );
    }
    check('no signed link in the log', !/signature|torznab\/download\?/.test(log), 'found');
    const refs = feeds.filter(({ body }) => /film-(torrent|magnet)|episode-\d|long-\d/.test(body));
    check('no reference of a provider in XML answers', refs.length === 0, refs[0]);
    const forged = answers.filter(({ body, location = '' }) =>
      `${body}${location}`.includes('forged.example'),
    );
    check('no answer uses the forged Host header', forged.length === 0, forged[0]);
  } finally {
    await trickstarr?.stop();
    await metadata.stop();
  }
}

const cleanUp = () => {
  for (const name of Object.keys(IMAGES)) docker('rm', '--force', '--volumes', containerOf(name));
  try {
    docker('network', 'rm', NETWORK);
  } catch {
    // There was none.
  }
};
cleanUp();
try {
  await main();
} finally {
  cleanUp();
}
const failed = evidence.checks.filter(({ passed }) => !passed).length;
if (process.argv[2] !== undefined) {
  writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
}
console.log(`\n${evidence.checks.length - failed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
