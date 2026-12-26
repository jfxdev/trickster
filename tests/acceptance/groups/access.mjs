/** Both credentials, sessions, the reverse proxies of the documentation, and what the log says about all of it. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPlugin } from '../plugins.mjs';
import { CADDY, documentedNginx, PASSKEY, PUBLIC_HOST } from '../world.mjs';

export default async function access({ world, check, project }) {
  const plugins = [buildPlugin(project, { id: 'paper' })];
  const settings = world.manual(plugins, {
    torznab: { feed: { movie: ['paper'] } },
    logging: { level: 'debug' },
  });
  // The file decides on the level here.
  const environment = { TRICKSTARR_LOG_LEVEL: '' };
  world.configure({ settings, environment });
  await world.start();
  const { secrets, request, basic, key } = world;
  const proxied = (path, options = {}) => request(path, { via: 'proxy', ...options });
  const origin = `https://${PUBLIC_HOST}`;
  const signIn = (password = secrets.password, headers = {}) =>
    proxied('/ui/api/session', {
      method: 'POST',
      json: { password },
      headers: { origin, ...headers },
    });

  await check('each credential opens its own doors only', async () => {
    const both = { ...key(), ...basic() };
    const swapped = { 'x-api-key': secrets.password, ...basic(secrets.apiKey) };
    const doors = {
      '/api/v1/providers': key(),
      '/metrics': key(),
      '/docs/': basic(),
      '/openapi.json': basic(),
      '/admin/v1/plugins': basic(),
      '/admin/v1/diagnostics/paper': basic(),
    };
    for (const [door, right] of Object.entries(doors)) {
      const wrong = right['x-api-key'] === undefined ? key() : basic();
      const status = async (headers) => (await proxied(door, { headers })).status;
      assert.notEqual(await status(right), 401, door);
      assert.equal(await status({}), 401, door);
      assert.equal(await status(wrong), 401, `${door} with the other credential`);
      assert.notEqual(await status(both), 401, door);
    }
    assert.equal((await proxied('/api/v1/providers', { headers: swapped })).status, 401);
    assert.equal((await proxied('/openapi.json', { headers: swapped })).status, 401);
  });
  await check(
    'the session of the web UI: cookie, CSRF token, other sites and its end',
    async () => {
      const answer = await signIn();
      assert.equal(answer.status, 200, answer.text);
      const [cookie] = answer.headers['set-cookie'];
      for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict'])
        assert.match(cookie, new RegExp(flag));
      assert.doesNotMatch(cookie, /Max-Age|Expires|Domain/i);
      const headers = { cookie: cookie.split(';')[0], origin };
      const { json: session } = await proxied('/ui/api/session', { headers });
      assert.ok(session.csrfToken, JSON.stringify(Object.keys(session)));
      const token = { 'x-csrf-token': session.csrfToken };
      const act = (more, path = '/ui/api/diagnostics/paper') =>
        proxied(path, {
          method: 'POST',
          json: { action: 'health' },
          headers: { ...headers, ...more },
        });
      assert.equal((await act({})).status, 403, 'without the token');
      assert.equal((await act({ 'x-csrf-token': 'x'.repeat(43) })).status, 403, 'wrong token');
      assert.equal((await act({ ...token, 'sec-fetch-site': 'cross-site' })).status, 403);
      assert.equal((await act(token)).status, 200);
      for (const path of ['/api/v1/providers', '/admin/v1/plugins', '/openapi.json']) {
        assert.equal((await proxied(path, { headers })).status, 401, `${path} with the cookie`);
      }
      for (const credential of [key(), basic()]) {
        assert.equal((await proxied('/ui/api/status', { headers: credential })).status, 401);
      }
      assert.equal((await proxied('/ui/api/status', { headers })).status, 200);
      await proxied('/ui/api/session', { method: 'DELETE', headers: { ...headers, ...token } });
      assert.equal((await proxied('/ui/api/status', { headers })).status, 401, 'after signing out');
      return { cookie: cookie.replace(/=[^;]+/, '=…') };
    },
  );
  await check('the pages forbid foreign scripts and frames', async () => {
    const { headers, text } = await proxied('/ui/');
    const policy = headers['content-security-policy'];
    assert.match(policy, /default-src 'none'|default-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /script-src[^;]*('unsafe-inline'|'unsafe-eval'|https?:|\*)/);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.doesNotMatch(text, /(src|href)="(https?:)?\/\//);
    return { policy };
  });

  await check('operators need TLS, and only the trusted proxy can say that there is', async () => {
    const claim = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.9.9.9' };
    for (const path of ['/openapi.json', '/admin/v1/plugins']) {
      const { json } = await request(path, { headers: { ...basic(), ...claim } });
      assert.equal(json.error.code, 'TLS_REQUIRED');
    }
    const direct = await request('/ui/api/session', {
      ...{ method: 'POST', json: { password: secrets.password }, headers: claim },
    });
    assert.equal(direct.json.error.code, 'TLS_REQUIRED');
  });
  await check('links ignore the host that a request claims', async () => {
    const headers = { ...key(), host: 'evil.example', 'x-forwarded-host': 'evil.example' };
    const { text, status } = await request('/torznab/api?t=search&q=paper', { headers });
    assert.equal(status, 200, text);
    assert.ok(text.includes(`${origin}/torznab/download`));
    assert.doesNotMatch(text, /evil\.example/);
  });

  let link;
  await check('Torznab works through the proxy, with the key in the address', async () => {
    const { text } = await proxied(`/torznab/api?t=search&q=paper&apikey=${secrets.apiKey}`);
    [link] = [...text.matchAll(/url="([^"]+)"/g)].map(([, url]) => url.replaceAll('&amp;', '&'));
    const file = await proxied(link.slice(origin.length));
    assert.ok([200, 302].includes(file.status), file.text);
    assert.equal(text.includes(secrets.apiKey), false);
    assert.equal(link.includes(secrets.apiKey), false);
    const forged = link.replace(
      /signature=(.)/,
      (_, first) => `signature=${first === 'A' ? 'B' : 'A'}`,
    );
    assert.notEqual(forged, link);
    assert.equal((await proxied(forged.slice(origin.length))).status, 401);
  });
  let release;
  await check('resolves metadata with a passkey in it', async () => {
    const { json } = await world.search('paper');
    release = json.items.find(({ metadata }) => metadata.name.endsWith('film-1'));
    const resolved = (await world.resolve(release.id)).json;
    assert.ok(Buffer.from(resolved.artifact.contentBase64, 'base64').includes(PASSKEY));
  });

  await check('no log line has a credential, session, signed link, passkey, ID or query', () => {
    const log = world.logs();
    assert.match(log, /"level":"debug"/);
    const signature = new URL(link).searchParams.get('signature');
    const forbidden = [...Object.values(secrets), signature, PASSKEY, release.id, release.guid];
    for (const text of forbidden) assert.equal(log.includes(text), false, 'found one');
    assert.doesNotMatch(log, /q=paper|Paper Lighthouse|trickstarr_session=|apikey=[^[*]/);
    return { lines: log.split('\n').length };
  });

  await check('the Caddy example works as well', async () => {
    const [, example] = /```caddyfile\n([^]*?)```/.exec(
      readFileSync(new URL('../../../docs/reverse-proxy.md', import.meta.url), 'utf8'),
    );
    const file = join(world.directory, 'Caddyfile');
    writeFileSync(
      file,
      `{\n\tauto_https disable_redirects\n}\n${example
        .replace('127.0.0.1:8080', `${world.at.server}:8080`)
        .replace('{\n', '{\n\ttls /certificates/proxy.pem /certificates/proxy.key\n')}`,
    );
    await world.swapProxy({
      image: CADDY,
      mounts: [`${file}:/etc/caddy/Caddyfile:ro`],
    });
    const answer = await signIn();
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.headers['set-cookie'][0], /Secure/);
    assert.equal((await proxied('/openapi.json', { headers: basic() })).status, 200);
  });
  await check('and so does nginx with a path in front', async () => {
    const below = documentedNginx(world.at.server)
      .replace('location / {', 'location /trickstarr/ {')
      .replace(
        `proxy_pass http://${world.at.server}:8080;`,
        `proxy_pass http://${world.at.server}:8080/;`,
      );
    writeFileSync(join(world.directory, 'nginx.conf'), below);
    await world.swapProxy();
    const entrance = await proxied('/trickstarr/');
    assert.equal(entrance.status, 302);
    const place = new URL(entrance.headers.location, `${origin}/trickstarr/`);
    const page = await proxied(place.pathname);
    assert.equal(page.status, 200);
    const [, base] = /<base href="([^"]+)"/.exec(page.text);
    const [, script] = /src="([^"]+)"/.exec(page.text);
    const url = new URL(script, new URL(base, place));
    assert.ok(url.pathname.startsWith('/trickstarr/'), url.pathname);
    assert.equal((await proxied(url.pathname)).status, 200);
    const session = await proxied('/trickstarr/ui/api/session', {
      ...{ method: 'POST', json: { password: secrets.password }, headers: { origin } },
    });
    assert.equal(session.status, 200);
    assert.doesNotMatch(session.headers['set-cookie'][0], /Path=/i);
    assert.equal((await proxied('/trickstarr/docs/', { headers: basic() })).status, 200);
  });
  writeFileSync(join(world.directory, 'nginx.conf'), documentedNginx(world.at.server));
  await world.swapProxy();

  await check(
    'ten wrong passwords block one client behind the proxy, whatever it claims',
    async () => {
      // Forgets the wrong attempts of the checks above, which count for the same minute.
      await world.stop();
      await world.start();
      const attempt = (password, n) => signIn(password, { 'x-forwarded-for': `203.0.113.${n}` });
      const statuses = [];
      for (let n = 0; n < 12; n += 1)
        statuses.push((await attempt('wrong-password-0000', n)).status);
      assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
      assert.deepEqual(statuses.slice(10), [429, 429]);
      const right = await attempt(secrets.password, 99);
      assert.equal(right.status, 429, 'even the right one');
      assert.ok(Number(right.headers['retry-after']) > 0);
      // Another client behind the same proxy, and the other credential, are not affected.
      const other = `fetch('https://${PUBLIC_HOST}/ui/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: process.argv[1] }) }).then((r) => console.log(r.status))`;
      const { stdout } = world.compose([
        ...['run', '--rm', '-T', '--no-deps', '-e', 'NODE_EXTRA_CA_CERTS=/certificates/ca.pem'],
        ...['--entrypoint', 'node', 'elsewhere', '-e', other, secrets.password],
      ]);
      assert.equal(stdout, '200');
      assert.equal((await proxied('/api/v1/providers', { headers: key() })).status, 200);
    },
  );

  await check(
    'a restart ends sessions and blocks, and new credentials replace the old ones',
    async () => {
      const guid = release.guid;
      await world.stop();
      await world.start();
      const cookie = (await signIn()).headers['set-cookie'][0].split(';')[0];
      const old = { ...secrets };
      const [answer] = [await world.resolve(release.id)];
      assert.equal(answer.status, 200);
      secrets.password = 'another-password-7531';
      secrets.apiKey = 'f'.repeat(16) + '0123456789abcdef'.repeat(3);
      Object.assign(world.variables, {
        TRICKSTARR_PASSWORD: secrets.password,
        TRICKSTARR_API_KEY: secrets.apiKey,
      });
      await world.stop();
      await world.start();
      assert.equal((await proxied('/ui/api/status', { headers: { cookie } })).status, 401);
      assert.equal((await proxied('/openapi.json', { headers: basic(old.password) })).status, 401);
      assert.equal(
        (await request('/api/v1/providers', { headers: { 'x-api-key': old.apiKey } })).status,
        401,
      );
      assert.equal((await proxied('/openapi.json', { headers: basic() })).status, 200);
      const stale = await world.resolve(release.id);
      assert.ok([400, 404, 410].includes(stale.status), stale.text);
      assert.equal((await proxied(link.slice(origin.length))).status, 401, 'the old signed link');
      const { json } = await world.search('paper');
      assert.equal(
        json.items.some((item) => item.guid === guid),
        false,
      );
      return { staleId: stale.json.error.code };
    },
  );

  await check('Docker secrets: nothing in the environment, and rotated by a restart', async () => {
    const [first, second] = ['first', 'second'].map((word) => ({
      password: `${word}-password-from-a-file`,
      apiKey: `${word}-key-from-a-file-0123456789abcdef`,
    }));
    const works = async ({ password, apiKey }) => [
      (await proxied('/openapi.json', { headers: basic(password) })).status,
      (await request('/api/v1/providers', { headers: { 'x-api-key': apiKey } })).status,
    ];
    world.keepSecretsInFiles(first);
    await world.stop();
    await world.start();
    assert.deepEqual(await works(first), [200, 200]);
    const seen = JSON.stringify(world.inspect());
    for (const secret of Object.values(first)) assert.equal(seen.includes(secret), false);
    // As docs/container.md says.
    world.keepSecretsInFiles(second);
    world.compose(['restart', 'trickstarr']);
    await world.start();
    assert.deepEqual(await works(first), [401, 401]);
    assert.deepEqual(await works(second), [200, 200]);
    const log = world.logs();
    for (const secret of Object.values({ ...first, two: second.password, three: second.apiKey })) {
      assert.equal(log.includes(secret), false);
    }
  });
}
