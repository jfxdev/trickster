/**
 * The real Prowlarr, Sonarr and Radarr reach the production container as a user's would: through the reverse proxy,
 * with TLS. scripts/interop.mjs checks everything they do afterwards, against the same server without a container.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTEROP_IMAGES } from '../../interop/images.mjs';
import { buildPlugin } from '../plugins.mjs';
import { docker, PUBLIC_HOST, until } from '../world.mjs';

const APP_KEY = '0123456789abcdef0123456789abcdef';
const APPS = {
  prowlarr: { last: 60, port: 9696, api: 'v1' },
  sonarr: { last: 61, port: 8989, api: 'v3' },
  radarr: { last: 62, port: 7878, api: 'v3' },
};

export default async function apps({ world, check, project }) {
  const plugins = [buildPlugin(project, { id: 'paper' })];
  const settings = world.manual(plugins, {
    torznab: { feed: { movie: ['paper lighthouse'], series: ['harbour of glass'] } },
    scraper: { requestsPerSecond: 10, burst: 20 },
  });
  world.configure({ settings });
  // The authorities that the image of Sonarr trusts, and the one of this test.
  const known = docker([
    'run',
    '--rm',
    '--entrypoint',
    'cat',
    INTEROP_IMAGES.sonarr,
    '/etc/ssl/certs/ca-certificates.crt',
  ]);
  const authorities = join(world.directory, 'authorities.pem');
  writeFileSync(
    authorities,
    `${known.stdout}\n${readFileSync(join(world.certificates, 'ca.pem'), 'utf8')}`,
  );
  const running = Object.entries(APPS).map(([name, { last, port, api }]) => {
    const address = world.add(name, last, {
      image: INTEROP_IMAGES[name],
      environment: {
        ...{ PUID: '1000', PGID: '1000', SSL_CERT_FILE: '/authorities.pem' },
        [`${name.toUpperCase()}__AUTH__APIKEY`]: APP_KEY,
      },
      volumes: [`${authorities}:/authorities.pem:ro`],
      extra_hosts: [`${PUBLIC_HOST}:${world.at.proxy}`],
      restart: 'no',
    });
    const url = `http://${address}:${port}`;
    const send = async (path, body) => {
      const response = await fetch(`${url}/api/${api}${path}`, {
        ...{ method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(60_000) },
        headers: { 'x-api-key': APP_KEY, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, text, json: text === '' ? undefined : JSON.parse(text) };
    };
    return { name, url, send };
  });
  await world.start();

  const indexer = async ({ name, send }, apiKey) => {
    const isProwlarr = name === 'prowlarr';
    const template = (await send('/indexer/schema')).json.find((one) =>
      isProwlarr ? one.name === 'Generic Torznab' : one.implementation === 'Torznab',
    );
    const values = { baseUrl: `https://${PUBLIC_HOST}/torznab`, apiPath: '/api', apiKey };
    for (const field of template.fields) if (field.name in values) field.value = values[field.name];
    const rss = { enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true };
    return { ...template, name: 'Trickstarr', ...(isProwlarr ? { appProfileId: 1 } : rss) };
  };
  for (const app of running) {
    await check(
      `${app.name}: registers the container behind TLS, but not with the password`,
      async () => {
        await until(
          app.name,
          () =>
            fetch(`${app.url}/ping`).then(
              ({ ok }) => ok,
              () => false,
            ),
          { timeoutMs: 120_000, everyMs: 500 },
        );
        const { version } = (await app.send('/system/status')).json;
        const wrong = await app.send('/indexer', await indexer(app, world.secrets.password));
        assert.equal(wrong.status, 400, wrong.text);
        const right = await app.send('/indexer', await indexer(app, world.secrets.apiKey));
        assert.equal(right.status, 201, right.text);
        return { version };
      },
    );
  }
  await check('prowlarr: searches, and passes on torrent metadata and a magnet link', async () => {
    const [prowlarr] = running;
    const { json } = await prowlarr.send('/search?query=paper%20lighthouse&type=search');
    const again = (await prowlarr.send('/search?query=paper%20lighthouse&type=search')).json;
    const guids = (releases) => releases.map(({ guid }) => guid).sort();
    assert.equal(json.length, 100);
    assert.deepEqual(guids(again), guids(json));
    const get = async (name) => {
      const { downloadUrl } = json.find(({ title }) => title === `Paper Lighthouse ${name}`);
      return fetch(downloadUrl, { redirect: 'manual' });
    };
    const file = Buffer.from(await (await get('film-1')).arrayBuffer());
    assert.ok(file.subarray(0, 12).toString().startsWith('d8:announce'));
    assert.match((await get('film-5')).headers.get('location'), /^magnet:\?xt=urn:btih:/);
    return { releases: json.length };
  });
  await check('no key, password or signed link is in the log', () => {
    const log = world.logs();
    for (const secret of Object.values(world.secrets)) assert.equal(log.includes(secret), false);
    assert.doesNotMatch(log, /signature=|torznab\/download\?/);
  });
}
