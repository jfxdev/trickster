// Checks a built image as it is meant to be deployed: with docker/compose.yaml.
// Usage: node scripts/container-smoke.mjs <image> [report.json]
// SMOKE_FORBIDDEN names text that must not occur anywhere in the image. SMOKE_VERSION and SMOKE_REVISION are what
// the image has to say about itself, everywhere.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [image, reportFile] = process.argv.slice(2);
assert.ok(image, 'Usage: container-smoke.mjs <image> [report.json]');

const path = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const PROBE = readFileSync(path('tests/container/browser-probe.mjs'), 'utf8');
const ADMIN_PROBE = readFileSync(path('tests/container/admin-probe.mjs'), 'utf8');
const PORT = process.env.SMOKE_PORT ?? '18080';
const password = randomBytes(18).toString('base64url');
const apiKey = randomBytes(32).toString('hex');
const project = `trickstarr-smoke-${randomBytes(3).toString('hex')}`;
const env = {
  ...process.env,
  TRICKSTARR_IMAGE: image,
  TRICKSTARR_PASSWORD: password,
  TRICKSTARR_API_KEY: apiKey,
  TRICKSTARR_HTTP_PORT: PORT,
  // There is no proxy with TLS here. That operators are refused without is checked with the plugin store.
  TRICKSTARR_ALLOW_INSECURE_HTTP: 'true',
};

function docker(args, { input, status = 0 } = {}) {
  const result = spawnSync('docker', args, { env, input, encoding: 'utf8', timeout: 120_000 });
  const output = `${result.stdout}${result.stderr}`;
  if (status !== null) assert.equal(result.status, status, `docker ${args[0]}: ${output}`);
  return { status: result.status, stdout: result.stdout.trim(), output };
}
const compose = (args, options) =>
  docker(['compose', '-p', project, '-f', path('docker/compose.yaml'), ...args], options);
const inside = (command, options) => compose(['exec', '-T', 'trickstarr', ...command], options);

const report = { image };
async function check(name, work) {
  const started = performance.now();
  await work();
  console.log(`ok   ${name} (${Math.round(performance.now() - started)} ms)`);
}

function inspectImage() {
  const [{ Config: config, Architecture: architecture }] = JSON.parse(
    docker(['image', 'inspect', image]).stdout,
  );
  assert.equal(config.User, '10001:10001');
  assert.ok(config.Healthcheck, 'the image has no health check');
  const names = config.Env.map((entry) => entry.split('=')[0]);
  assert.deepEqual(
    names.filter((name) => /pass|secret|token|api_?key|proxy/i.test(name)),
    [],
  );
  const history = docker(['history', '--no-trunc', '--format', '{{.CreatedBy}}', image]).stdout;
  assert.doesNotMatch(history, /TRICKSTARR_(PASSWORD|API_KEY)|no-sandbox/);
  report.architecture = architecture;
  report.version = config.Labels['org.opencontainers.image.version'];
  report.revision = config.Labels['org.opencontainers.image.revision'];
  const { SMOKE_VERSION: version = report.version, SMOKE_REVISION: revision = report.revision } =
    process.env;
  assert.deepEqual([report.version, report.revision], [version, revision], 'another build');
  const build = docker([
    'run',
    '--rm',
    '--entrypoint',
    'cat',
    image,
    '/app/apps/server/build.json',
  ]);
  assert.deepEqual(JSON.parse(build.stdout), { version, revision });
  // The compiled server itself, because that is what sources get to see.
  const module = '/app/apps/server/dist/infrastructure/version.js';
  const code = `import('${module}').then((it) => console.log(it.USER_AGENT))`;
  const agent = docker(['run', '--rm', '--entrypoint', 'node', image, '-e', code]);
  assert.equal(agent.stdout.trim(), `Trickstarr/${version}`);
}

/** Measures the image's file system and looks for the forbidden text in all of it. */
async function searchImage(needle) {
  const id = docker(['create', image]).stdout;
  try {
    const found = await new Promise((resolve, reject) => {
      const child = spawn('docker', ['export', id], { stdio: ['ignore', 'pipe', 'inherit'] });
      let hit = false;
      let tail = Buffer.alloc(0);
      let bytes = 0;
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        const block = Buffer.concat([tail, chunk]);
        if (needle) hit ||= block.includes(needle);
        tail = block.subarray(-(needle?.length ?? 1));
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`docker export exited with ${code}`));
        report.uncompressedBytes = bytes;
        resolve(hit);
      });
    });
    assert.equal(found, false, 'the image contains text that must stay out of it');
  } finally {
    docker(['rm', id]);
  }
}

function rejectsConfiguration() {
  const start = (...variables) =>
    docker(['run', '--rm', ...variables.flatMap((entry) => ['-e', entry]), image], { status: 1 })
      .output;

  const missing = start();
  assert.match(missing, /SECRETS_INVALID/);
  assert.match(missing, /TRICKSTARR_PASSWORD is required/);
  assert.match(missing, /TRICKSTARR_API_KEY is required/);
  assert.match(start('TRICKSTARR_PASSWORD=short', `TRICKSTARR_API_KEY=${apiKey}`), /at least 12/);

  const placeholder = 'change-me-change-me-change-me-change-me';
  const weak = start(`TRICKSTARR_PASSWORD=${password}`, `TRICKSTARR_API_KEY=${placeholder}`);
  assert.match(weak, /insecure default/);
  assert.equal(weak.includes(placeholder), false, 'the rejected key was printed');
  assert.match(
    start(`TRICKSTARR_PASSWORD=${apiKey}`, `TRICKSTARR_API_KEY=${apiKey}`),
    /must differ/,
  );

  const valid = [`TRICKSTARR_PASSWORD=${password}`, `TRICKSTARR_API_KEY=${apiKey}`];
  assert.match(start(...valid, 'TRICKSTARR_PORT=http'), /CONFIG_INVALID/);
}

const get = (route, headers = {}) =>
  fetch(`http://127.0.0.1:${PORT}${route}`, { headers, signal: AbortSignal.timeout(5000) });

/** The server is the only child of the init process. */
const serverStatus = () =>
  inside(['sh', '-c', 'cat /proc/$(cat /proc/1/task/1/children | cut -d" " -f1)/status']).stdout;

async function startService() {
  compose(['create', '--no-build']);
  const started = performance.now();
  compose(['start']);
  for (;;) {
    const response = await get('/healthz').catch(() => undefined);
    if (response?.ok) break;
    assert.ok(performance.now() - started < 30_000, compose(['logs'], { status: null }).output);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  report.startupMs = Math.round(performance.now() - started);
  report.serverRssMiB = Math.round(Number(/^VmRSS:\s+(\d+)/m.exec(serverStatus())?.[1]) / 1024);
  // The image's own health check must agree.
  compose(['up', '--no-build', '--wait', '--wait-timeout', '30']);
}

async function answers() {
  assert.deepEqual(await (await get('/healthz')).json(), { status: 'ok' });
  assert.deepEqual(await (await get('/readyz')).json(), { status: 'ready' });
  assert.equal((await get('/api/none')).status, 401);
  assert.equal((await get('/api/none', { 'x-api-key': `${apiKey}x` })).status, 401);
  assert.equal((await get('/api/none', { 'x-api-key': password })).status, 401);
  assert.equal((await get('/api/none', { 'x-api-key': apiKey })).status, 404);

  const key = { 'x-api-key': apiKey };
  assert.deepEqual(await (await get('/api/v1/providers', key)).json(), { providers: [] });
  const caps = await get(`/torznab/api?t=caps&apikey=${apiKey}`);
  assert.match(await caps.text(), /<caps>.*<search available="no"/s);
}

/** The documentation must come out of the image completely, and only for the operator. */
async function documentsItself() {
  const basic = (secret) => ({
    authorization: `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}`,
  });
  const operator = basic(password);
  assert.equal((await get('/docs')).status, 401);
  assert.equal((await get('/openapi.json', basic(apiKey))).status, 401);
  assert.equal((await get('/openapi.json', { 'x-api-key': apiKey })).status, 401);
  const { paths } = await (await get('/openapi.json', operator)).json();
  assert.ok(paths['/api/v1/search']);

  const page = await (await get('/docs', operator)).text();
  const assets = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, url]) => url);
  assert.ok(assets.length > 4, 'the page has no assets');
  for (const url of assets) {
    assert.match(url, /^\/docs\//);
    assert.equal((await get(url, operator)).status, 200, `${url} is missing`);
  }
}

/** The web UI must come out of the same process, port and image, and keep to its own paths. */
async function servesWebUi() {
  const root = await fetch(`http://127.0.0.1:${PORT}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), 'ui/');
  const response = await get('/ui/');
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /script-src 'self'/);
  assert.doesNotMatch(policy, /unsafe/);
  const page = await response.text();
  const assets = [...page.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(([, url]) => url);
  assert.ok(
    assets.some((url) => url.endsWith('.js')) && assets.some((url) => url.endsWith('.css')),
  );
  assert.doesNotMatch(page, /(src|href)="(https?:)?\/\//);
  report.webUi = {};
  for (const url of assets) {
    const asset = await get(`/ui/${url}`, { 'accept-encoding': 'gzip' });
    assert.equal(asset.status, 200, `${url} is missing`);
    if (url.startsWith('assets/')) {
      assert.equal(asset.headers.get('content-encoding'), 'gzip');
      report.webUi[url] = Number(asset.headers.get('content-length'));
    }
    await asset.arrayBuffer();
  }
  assert.equal(await (await get('/ui/providers')).text(), page);
  assert.equal((await get('/ui/assets/none.js')).status, 404);
  assert.equal((await get('/none')).status, 404);

  const api = `http://127.0.0.1:${PORT}/ui/api`;
  const signIn = (secret) =>
    fetch(`${api}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: secret }),
    });
  assert.equal((await signIn(apiKey)).status, 401);
  assert.equal((await get('/ui/api/status', { 'x-api-key': apiKey })).status, 401);
  const session = await signIn(password);
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie');
  assert.match(cookie, /; HttpOnly; SameSite=Strict/);
  const headers = { cookie: cookie.split(';')[0] };
  const status = await (await get('/ui/api/status', headers)).json();
  assert.equal(status.ready, true);
  assert.equal(status.version, report.version, 'the web UI shows another version');
  const metrics = await (await get('/metrics', { 'x-api-key': apiKey })).text();
  assert.ok(metrics.includes(`trickstarr_build_info{version="${report.version}"} 1`));
  assert.equal((await get('/api/v1/providers', headers)).status, 401);
  assert.equal((await get('/openapi.json', headers)).status, 401);
  const end = (more) =>
    fetch(`${api}/session`, { method: 'DELETE', headers: { ...headers, ...more } });
  assert.equal((await end({})).status, 403);
  assert.equal((await end({ 'x-csrf-token': (await session.json()).csrfToken })).status, 204);
  assert.equal((await get('/ui/api/status', headers)).status, 401);
}

function isConfined() {
  assert.equal(inside(['id', '-u']).stdout, '10001');
  const status = inside(['cat', '/proc/1/status']).stdout;
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^CapBnd:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^Seccomp:\s+2$/m);
  for (const target of ['/app/x', '/plugins/x', '/app/apps/server/assets/filters/vendor/x']) {
    assert.notEqual(inside(['touch', target], { status: null }).status, 0, `${target} is writable`);
  }
  inside(['touch', '/data/kept', '/tmp/x']);
  const providers = inside([
    'find',
    '/app',
    '-path',
    '*provider-mock*',
    '-o',
    '-name',
    'providers',
  ]);
  assert.equal(providers.stdout, '', 'the image contains a provider');
  assert.match(inside(['cat', '/licenses/licensing.md']).stdout, /The EasyList authors/);
  assert.match(inside(['cat', '/licenses/swagger-ui/NOTICE']).stdout, /SmartBear/);
  assert.match(inside(['cat', '/licenses/web/license.md']).stdout, /primevue/i);
  const web = inside(['find', '/app/apps/web', '-type', 'f']).stdout.split('\n');
  assert.deepEqual(
    web.filter(
      (file) => !/^\/app\/apps\/web\/dist\/(assets\/)?[\w.-]+\.(html|css|js|svg)$/.test(file),
    ),
    [],
    'the image contains more of the web UI than its files',
  );
  const setuid = inside(['find', '/usr', '-perm', '/6000', '-type', 'f']).stdout;
  assert.equal(setuid, '', 'the image contains setuid programs');
}

function sandboxWorks() {
  const result = JSON.parse(inside(['node', '--input-type=module', '-'], { input: PROBE }).stdout);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.title, 'works');
  assert.ok(result.renderers.length > 0, 'no renderer was seen');
  for (const renderer of result.renderers) {
    assert.equal(renderer.namespaced, true, 'a renderer is outside the namespace sandbox');
    assert.equal(renderer.filtered, true, 'a renderer has no seccomp filter of its own');
  }
  assert.equal(result.unsandboxed, false, 'the browser was started with its sandbox off');
  report.chromium = result.version;
  report.memory = result.memory;
  report.processes = result.processes;
  report.tasks = result.tasks;
}

/** Without permission to create the sandbox the browser must not start at all. */
function failsClosed() {
  const { stdout } = docker(
    // prettier-ignore
    ['run', '--rm', '-i', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', image, '--input-type=module', '-'],
    { input: PROBE },
  );
  const result = JSON.parse(stdout);
  assert.match(result.error ?? 'the browser started', /browser is not available/);
}

/** A plugin that does nothing, packed as its author would. In Base64. */
function syntheticPlugin() {
  const manifest = JSON.stringify({
    manifestVersion: 1,
    id: 'smoke',
    version: '1.0.0',
    sdk: '^0.2.0',
    categories: ['movie'],
    capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
    allowedHosts: ['source.example'],
    ratePolicy: { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 },
    cachePolicy: { searchTtlSeconds: 60, emptyTtlSeconds: 10, healthTtlSeconds: 10 },
    configSchema: { type: 'object', additionalProperties: false },
    maintainers: [{ name: 'Nobody' }],
  });
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-smoke-'));
  try {
    writeFileSync(join(directory, 'manifest.json'), manifest);
    writeFileSync(
      join(directory, 'plugin.mjs'),
      `export default { manifest: ${manifest}, search() {}, resolve() {}, health() {} };`,
    );
    const files = ['manifest.json', 'plugin.mjs'];
    const packed = spawnSync('tar', ['-czf', '-', '-C', directory, ...files]);
    assert.equal(packed.status, 0, 'the plugin could not be packed');
    return packed.stdout.toString('base64');
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/**
 * In managed mode and with one volume: a second server must not start, and a killed one must not be in the way. What
 * the operator installs through the first is what the next one runs.
 */
async function ownsItsStore() {
  const volume = `${project}-store`;
  const options = [
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--security-opt=seccomp=${path('docker/seccomp.json')}`,
    '--read-only',
    '--tmpfs=/tmp',
    `--volume=${volume}:/data`,
    '--env=TRICKSTARR_PASSWORD',
    '--env=TRICKSTARR_API_KEY',
    '--env=TRICKSTARR_PLUGIN_MODE=managed',
    '--env=TRICKSTARR_TRUSTED_PROXIES=127.0.0.1',
  ];
  const ready = "const r = await fetch('http://127.0.0.1:8080/readyz'); process.exit(r.ok ? 0 : 1)";
  const starts = async (name) => {
    docker(['run', '--detach', '--name', name, ...options, image]);
    const probe = ['exec', name, 'node', '--input-type=module', '-e', ready];
    const started = performance.now();
    while (docker(probe, { status: null }).status !== 0) {
      assert.ok(performance.now() - started < 30_000, docker(['logs', name]).output);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const archive = syntheticPlugin();
  const administer = (name, phase) => {
    const variables = ['-e', `PROBE_PHASE=${phase}`, '-e', `PROBE_ARCHIVE=${archive}`];
    docker(['exec', '-i', ...variables, name, 'node', '--input-type=module', '-'], {
      input: ADMIN_PROBE,
    });
  };
  const names = [`${volume}-1`, `${volume}-2`];
  try {
    await starts(names[0]);
    const second = docker(['run', '--rm', ...options, image], { status: 1 }).output;
    assert.match(second, /STORE_BUSY/);
    administer(names[0], 'install');
    docker(['kill', names[0]]);
    await starts(names[1]);
    administer(names[1], 'use');
    for (const name of names) {
      const { output } = docker(['logs', name]);
      assert.match(output, /administrative operation/);
      for (const secret of [password, apiKey]) assert.equal(output.includes(secret), false);
    }
  } finally {
    docker(['rm', '--force', ...names], { status: null });
    docker(['volume', 'rm', volume], { status: null });
  }
}

function stops() {
  const id = compose(['ps', '-q', 'trickstarr']).stdout;
  const started = performance.now();
  compose(['stop']);
  report.shutdownMs = Math.round(performance.now() - started);
  const [{ State: state }] = JSON.parse(docker(['inspect', id]).stdout);
  assert.equal(state.ExitCode, 0, 'the service did not stop cleanly');
  assert.equal(state.OOMKilled, false);

  const { output } = compose(['logs', '--no-color']);
  assert.doesNotMatch(output, /filter lists are not downloaded/);
  for (const secret of [password, apiKey]) {
    assert.equal(output.includes(secret), false, 'a secret reached the log');
  }

  compose(['rm', '-f']);
  compose(['up', '-d', '--no-build', '--wait', '--wait-timeout', '30']);
  inside(['test', '-f', '/data/kept']);
  compose(['kill', '-s', 'SIGINT']);
  const again = compose(['ps', '-aq', 'trickstarr']).stdout;
  assert.equal(docker(['wait', again]).stdout, '0');
}

/** With the Redis profile and both credentials in files, which are then exchanged. */
async function readsSecretFiles() {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-smoke-secrets-'));
  const redisPassword = randomBytes(24).toString('hex');
  const secrets = [password, apiKey, redisPassword];
  const store = (newPassword, newKey) => {
    // Readable for the user of the container. The directory keeps everybody else out.
    writeFileSync(join(directory, 'password'), `${newPassword}\n`, { mode: 0o644 });
    writeFileSync(join(directory, 'api_key'), `${newKey}\n`, { mode: 0o644 });
    secrets.push(newPassword, newKey);
  };
  const variables = {
    TRICKSTARR_SECRETS_DIR: directory,
    TRICKSTARR_REDIS_PASSWORD: redisPassword,
    TRICKSTARR_REDIS_URL: `redis://:${redisPassword}@redis:6379`,
    // What the files replace must not matter, and must not reach the container.
    TRICKSTARR_PASSWORD: 'unused-password-of-the-environment',
    TRICKSTARR_API_KEY: '',
  };
  const both = (args, options) =>
    compose(['-f', path('docker/compose.secrets.yaml'), '--profile', 'redis', ...args], options);
  const statusWith = async (secret) =>
    (await get('/api/v1/providers', { 'x-api-key': secret })).status;
  const operatorStatus = async (secret) => {
    const credentials = Buffer.from(`admin:${secret}`).toString('base64');
    return (await get('/openapi.json', { authorization: `Basic ${credentials}` })).status;
  };
  /** Connections to the container before are only found to be closed once somebody uses them. */
  const reachable = async () => {
    const started = performance.now();
    while (!(await get('/healthz').catch(() => undefined))?.ok) {
      assert.ok(performance.now() - started < 30_000, 'the service cannot be reached');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const first = [randomBytes(18).toString('base64url'), randomBytes(32).toString('hex')];
  const second = [randomBytes(18).toString('base64url'), randomBytes(32).toString('hex')];
  const start = ['up', '-d', '--no-build', '--wait', '--wait-timeout', '60'];
  compose(['down', '--timeout', '1']);
  const original = { ...env };
  Object.assign(env, variables);
  try {
    store(...first);
    both(start);
    await reachable();
    assert.equal(await statusWith(first[1]), 200);
    assert.equal(await operatorStatus(first[0]), 200);
    const inspected = docker(['inspect', both(['ps', '-q', 'trickstarr']).stdout]).stdout;
    for (const secret of [...first, variables.TRICKSTARR_PASSWORD]) {
      assert.equal(inspected.includes(secret), false, 'docker inspect shows a secret');
    }

    assert.match(both(['logs', 'trickstarr']).output, /redis cache connected/);
    const [redis] = JSON.parse(docker(['inspect', both(['ps', '-q', 'redis']).stdout]).stdout);
    assert.deepEqual(redis.HostConfig.PortBindings ?? {}, {}, 'Redis has a port on the host');
    assert.deepEqual(redis.Mounts, [], 'Redis has a volume');
    const cli = (...args) => both(['exec', '-T', ...args, 'redis', 'redis-cli', 'ping']).stdout;
    assert.equal(cli(), 'PONG');
    assert.match(cli('-e', 'REDISCLI_AUTH='), /NOAUTH/);

    store(...second);
    both(['restart', 'trickstarr']);
    both(start);
    await reachable();
    assert.equal(await statusWith(second[1]), 200);
    assert.equal(await statusWith(first[1]), 401);
    assert.equal(await operatorStatus(second[0]), 200);
    assert.equal(await operatorStatus(first[0]), 401);
    const { output } = both(['logs', '--no-color']);
    for (const secret of secrets) {
      assert.equal(output.includes(secret), false, 'a secret reached the log');
    }
  } finally {
    both(['down', '--volumes', '--timeout', '1'], { status: null });
    for (const name of Object.keys(variables)) delete env[name];
    Object.assign(env, original);
    rmSync(directory, { recursive: true });
  }
}

try {
  await check('image metadata', inspectImage);
  await check('size and forbidden text', () => searchImage(process.env.SMOKE_FORBIDDEN));
  await check('missing and invalid configuration is refused', rejectsConfiguration);
  await check('starts and becomes healthy', startService);
  await check('health, readiness and API key', answers);
  await check('documentation for the operator, from local files', documentsItself);
  await check('web UI from the same process, with its own session', servesWebUi);
  await check('runs unprivileged on a read-only file system', isConfined);
  await check('Chromium runs inside its sandbox', sandboxWorks);
  await check('Chromium does not start without its sandbox', failsClosed);
  await check('one server owns the plugin store, and the operator fills it over TLS', ownsItsStore);
  await check('stops cleanly and keeps /data', stops);
  await check('secrets from files, their rotation, and the Redis profile', readsSecretFiles);
  console.log(JSON.stringify(report, null, 2));
  if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  compose(['down', '--volumes', '--timeout', '1'], { status: null });
}
