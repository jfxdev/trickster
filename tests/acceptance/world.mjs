/**
 * The image under test as `docker/compose.yaml` runs it, in networks without a way out: next to it a synthetic source
 * with its own DNS server, a canary at a private address, and a reverse proxy with the configuration that
 * docs/reverse-proxy.md recommends. Nothing in the image or in its settings is made easier for the test, except that
 * Node.js is told about one more certificate authority (`NODE_EXTRA_CA_CERTS`).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const PUBLIC_HOST = 'trickstarr.example.org';
export const NGINX =
  'nginx:stable-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce';
export const CADDY =
  'caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
export const PASSKEY = 'passkey-hunter2';
const path = (name) => fileURLToPath(new URL(`../../${name}`, import.meta.url));

export function docker(args, { input, status = 0, env = process.env, timeout = 120_000 } = {}) {
  const options = { env, input, encoding: 'utf8', timeout, maxBuffer: 2 ** 28 };
  const result = spawnSync('docker', args, options);
  const output = `${result.stdout}${result.stderr}`;
  if (status !== null) {
    assert.equal(result.status, status, `docker ${args.slice(0, 6).join(' ')}: ${output}`);
  }
  return { status: result.status, stdout: result.stdout.trim(), output };
}

function createCertificates(directory) {
  mkdirSync(directory);
  const run = (...args) => execFileSync('openssl', args, { cwd: directory, stdio: 'pipe' });
  const key = (name) => ['-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`];
  run('req', '-x509', ...key('ca'), '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Acceptance CA');
  const names = {
    source: ['*.source.example', 'foreign.example'],
    proxy: [PUBLIC_HOST],
  };
  for (const [name, hosts] of Object.entries(names)) {
    writeFileSync(
      join(directory, `${name}.ext`),
      `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(',')}\n`,
    );
    run('req', ...key(name), '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    run(
      ...['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key'],
      ...['-CAcreateserial', '-days', '2', '-extfile', `${name}.ext`, '-out', `${name}.pem`],
    );
    chmodSync(join(directory, `${name}.key`), 0o644);
  }
}

/** The first nginx example of the documentation, with the certificate and the address of the server filled in. */
export function documentedNginx(upstream) {
  const [, example] = /```nginx\n([^]*?)```/.exec(
    readFileSync(path('docs/reverse-proxy.md'), 'utf8'),
  );
  const server = example
    .replace(
      '# ssl_certificate and ssl_certificate_key',
      'ssl_certificate /certificates/proxy.pem; ssl_certificate_key /certificates/proxy.key;',
    )
    .replaceAll('http://127.0.0.1:8080', `http://${upstream}:8080`);
  assert.equal(server.split(`http://${upstream}:8080`).length, 3, 'the example has changed');
  return `events {}\nhttp {\naccess_log off;\n${server}}\n`;
}

export async function until(what, work, { timeoutMs = 30_000, everyMs = 50 } = {}) {
  const started = performance.now();
  for (;;) {
    const value = await work();
    if (value) return value;
    assert.ok(performance.now() - started < timeoutMs, `gave up waiting: ${what}`);
    await sleep(everyMs);
  }
}

/**
 * `index` keeps the networks of worlds that exist at once apart. `yaml` is the configuration file, as an object.
 */
export async function createWorld({ image, index, name }) {
  const directory = mkdtempSync(join(tmpdir(), `trickstarr-acceptance-${name}-`));
  chmodSync(directory, 0o755);
  const project = `acceptance-${name}-${randomBytes(3).toString('hex')}`;
  const edge = (last) => `10.91.${index}.${last}`;
  const outside = (last) => `11.77.${index}.${last}`;
  const hidden = (last) => `10.92.${index}.${last}`;
  const at = {
    server: edge(10),
    proxy: edge(20),
    redis: edge(30),
    prometheus: edge(40),
    source: outside(10),
  };
  const certificates = join(directory, 'certificates');
  createCertificates(certificates);
  for (const part of ['config', 'plugins', 'bundles', 'secrets']) mkdirSync(join(directory, part));
  const secrets = {
    // Never begins with a hyphen, which commands would take for an option.
    password: `p${randomBytes(18).toString('base64url')}`,
    apiKey: randomBytes(32).toString('hex'),
    redisPassword: randomBytes(24).toString('hex'),
  };
  const zone = {
    'files.source.example': [at.source],
    ...Object.fromEntries(
      Array.from({ length: 8 }, (_, n) => [`s${n}.source.example`, [at.source]]),
    ),
    'foreign.example': [at.source],
    'private.source.example': [hidden(10)],
    'metadata.source.example': ['169.254.169.254'],
    'mixed.source.example': [at.source, hidden(10)],
    'rebind.source.example': [[at.source], [hidden(10)]],
  };
  writeFileSync(join(directory, 'resolv.conf'), `nameserver ${at.source}\noptions ndots:0\n`);
  const networks = {
    edge: { internal: true, ipam: { config: [{ subnet: `10.91.${index}.0/24` }] } },
    sources: { internal: true, ipam: { config: [{ subnet: `11.77.${index}.0/24` }] } },
    hidden: { internal: true, ipam: { config: [{ subnet: `10.92.${index}.0/24` }] } },
  };
  const helper = (role, network, address) => ({
    image,
    entrypoint: ['node', '/source.mjs'],
    user: '0',
    environment: { ROLE: role, ZONE: JSON.stringify(zone) },
    healthcheck: { disable: true },
    volumes: [
      `${path('tests/acceptance/source.mjs')}:/source.mjs:ro`,
      `${certificates}:/certificates:ro`,
    ],
    networks: { [network]: { ipv4_address: address } },
  });

  let settings = {};
  let environment = {};
  let limits = {};
  const nginx = {
    image: NGINX,
    mounts: [`${join(directory, 'nginx.conf')}:/etc/nginx/nginx.conf:ro`],
  };
  let proxy = nginx;
  let monitoring = false;
  let secretFiles = false;
  let more = {};
  function writeFiles() {
    const override = {
      services: {
        trickstarr: {
          restart: 'no',
          environment: {
            TRICKSTARR_CONFIG_FILE: '/config/trickstarr.yaml',
            NODE_EXTRA_CA_CERTS: '/certificates/ca.pem',
            ...environment,
          },
          volumes: [
            `${join(directory, 'config')}:/config:ro`,
            `${join(directory, 'plugins')}:/plugins:ro`,
            `${join(directory, 'bundles')}:/bundles:ro`,
            `${join(certificates, 'ca.pem')}:/certificates/ca.pem:ro`,
            `${join(directory, 'resolv.conf')}:/etc/resolv.conf:ro`,
          ],
          extra_hosts: [`redis:${at.redis}`],
          networks: {
            edge: { ipv4_address: at.server },
            sources: { ipv4_address: outside(20) },
            hidden: { ipv4_address: hidden(20) },
          },
          ...limits,
        },
        redis: { networks: { edge: { ipv4_address: at.redis } }, restart: 'no' },
        source: helper('source', 'sources', at.source),
        canary: helper('canary', 'hidden', hidden(10)),
        proxy: {
          image: proxy.image,
          volumes: [...proxy.mounts, `${certificates}:/certificates:ro`],
          networks: { edge: { ipv4_address: at.proxy } },
        },
        // One more client, with an address of its own.
        elsewhere: {
          image,
          profiles: ['elsewhere'],
          extra_hosts: [`${PUBLIC_HOST}:${at.proxy}`],
          volumes: [`${join(certificates, 'ca.pem')}:/certificates/ca.pem:ro`],
          networks: { edge: {} },
        },
      },
      networks,
    };
    Object.assign(override.services, more);
    if (monitoring) {
      override.services.prometheus = {
        restart: 'no',
        networks: { edge: { ipv4_address: at.prometheus } },
      };
    }
    // JSON is YAML, except for the tag that takes the published port away.
    const text = JSON.stringify(override).replace(
      '"restart":"no","environment"',
      '"ports": !reset [], "restart":"no","environment"',
    );
    writeFileSync(
      join(directory, 'compose.override.yaml'),
      text.replace('"prometheus":{', '"prometheus":{"ports": !reset [],'),
    );
    writeFileSync(
      join(directory, 'config/trickstarr.yaml'),
      JSON.stringify({ version: 1, ...settings }),
    );
  }
  writeFileSync(join(directory, 'nginx.conf'), documentedNginx(at.server));
  writeFiles();

  const variables = {
    TRICKSTARR_IMAGE: image,
    TRICKSTARR_PASSWORD: secrets.password,
    TRICKSTARR_API_KEY: secrets.apiKey,
    TRICKSTARR_PUBLIC_URL: `https://${PUBLIC_HOST}`,
    TRICKSTARR_TRUSTED_PROXIES: at.proxy,
  };
  const files = [path('docker/compose.yaml'), join(directory, 'compose.override.yaml')];
  const compose = (args, options = {}) => {
    const used = [
      ...(monitoring ? [path('docker/compose.monitoring.yaml')] : []),
      ...files,
      ...(secretFiles ? [path('docker/compose.secrets.yaml')] : []),
    ];
    // The first file says what relative paths start from, which is the same directory for both.
    return docker(['compose', '-p', project, ...used.flatMap((file) => ['-f', file]), ...args], {
      ...options,
      env: { ...process.env, ...variables },
    });
  };
  const ca = readFileSync(join(certificates, 'ca.pem'));

  /** One request. `via: 'proxy'` goes through nginx with TLS, everything else straight to the container. */
  function request(target, options = {}) {
    const { via, method = 'GET', headers = {}, body, json, agent, timeoutMs = 60_000 } = options;
    const throughProxy = via === 'proxy';
    const content = json === undefined ? body : JSON.stringify(json);
    const settled = {
      host: throughProxy ? at.proxy : at.server,
      port: throughProxy ? 443 : 8080,
      path: target,
      method,
      agent: agent ?? false,
      headers: {
        ...(throughProxy ? { host: PUBLIC_HOST } : {}),
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
        ...(content === undefined ? {} : { 'content-length': Buffer.byteLength(content) }),
        ...headers,
      },
      ...(throughProxy ? { ca, servername: PUBLIC_HOST } : {}),
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    };
    return new Promise((resolve, reject) => {
      const outgoing = (throughProxy ? https : http).request(settled, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          const isJson = (response.headers['content-type'] ?? '').startsWith('application/json');
          resolve({
            status: response.statusCode,
            headers: response.headers,
            bytes,
            text,
            json: isJson ? JSON.parse(text) : undefined,
          });
        });
      });
      outgoing.on('error', reject);
      outgoing.end(content);
    });
  }

  const key = () => ({ 'x-api-key': secrets.apiKey });
  const basic = (secret = secrets.password) => ({
    authorization: `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}`,
  });
  const search = (title, options = {}) => {
    const { providers, cursor, pageSize = 20, ...rest } = options;
    return request('/api/v1/search', {
      method: 'POST',
      headers: key(),
      json: {
        query: { category: 'movie', title, pageSize },
        ...(providers === undefined ? {} : { providers }),
        ...(cursor === undefined ? {} : { cursor }),
      },
      ...rest,
    });
  };
  const resolve = (id, options = {}) =>
    request(`/api/v1/releases/${id}/resolve`, { method: 'POST', headers: key(), ...options });
  const admin = (method, target, options = {}) =>
    request(`/admin/v1${target}`, {
      via: 'proxy',
      method,
      ...options,
      headers: { ...basic(), 'x-trickstarr-csrf': '1', ...options.headers },
    });

  const control = (address) => async (method) => {
    const response = await fetch(`http://${address}:8000/`, { method });
    return response.json();
  };
  const source = control(at.source);
  const canary = control(hidden(10));

  const world = {
    at,
    project,
    directory,
    certificates,
    secrets,
    ca,
    variables,
    compose,
    request,
    search,
    resolve,
    admin,
    key,
    basic,
    /** What the source and the canary have seen since the last call. */
    seen: { source: () => source('DELETE'), canary: () => canary('DELETE') },
    container: () => compose(['ps', '-aq', 'trickstarr']).stdout,
    inspect: () => JSON.parse(docker(['inspect', world.container()]).stdout)[0],
    logs: () => compose(['logs', '--no-color', '--no-log-prefix', 'trickstarr']).output,
    inside: (command, options) => compose(['exec', '-T', 'trickstarr', ...command], options),
    /** Changes what the next start gets. */
    configure: (changes) => {
      ({ settings = settings, environment = environment, limits = limits } = changes);
      writeFiles();
    },
    /** Puts a plugin into the read-only directory of the manual mode, and returns its entry of the allowlist. */
    mountPlugin: ({ id, version, manifest, artifact, manifestSha256, artifactSha256 }) => {
      const place = join(directory, 'plugins', id, version);
      mkdirSync(place, { recursive: true });
      writeFileSync(join(place, 'manifest.json'), manifest);
      writeFileSync(join(place, 'plugin.mjs'), artifact);
      return { id, path: `${id}/${version}`, manifestSha256, artifactSha256 };
    },
    manual: (plugins, more = {}, configs = {}) => ({
      ...more,
      plugins: { directory: '/plugins', allow: plugins.map(world.mountPlugin) },
      providers: Object.fromEntries(
        plugins.map(({ id }) => [id, { enabled: true, config: configs[id] ?? {} }]),
      ),
    }),
    /** Replaces the proxy, by default with nginx and its present configuration. */
    swapProxy: async (next = nginx) => {
      proxy = next;
      writeFiles();
      compose(['up', '-d', '--no-build', '--force-recreate', '--no-deps', 'proxy']);
      await until('the proxy', () =>
        request('/healthz', { via: 'proxy' }).then(
          ({ status }) => status < 500,
          () => false,
        ),
      );
    },
    /** Leaves an empty volume behind, as on a new machine. The server must not run. */
    wipe: () => {
      const empty = 'rm -rf /data/* /data/.[!.]*';
      compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'sh', 'trickstarr', '-c', empty]);
    },
    /** Adds a container next to the proxy and starts it. */
    add: (name, last, service) => {
      const address = edge(last);
      more = { ...more, [name]: { networks: { edge: { ipv4_address: address } }, ...service } };
      writeFiles();
      compose(['up', '-d', '--no-build', '--no-deps', name]);
      return address;
    },
    /** Hands both credentials over as Docker secrets, or writes new ones into the files. */
    keepSecretsInFiles: ({ password, apiKey }) => {
      secretFiles = true;
      const place = join(directory, 'secrets');
      writeFileSync(join(place, 'password'), `${password}\n`, { mode: 0o644 });
      writeFileSync(join(place, 'api_key'), `${apiKey}\n`, { mode: 0o644 });
      Object.assign(secrets, { password, apiKey });
      Object.assign(variables, {
        ...{ TRICKSTARR_PASSWORD: '', TRICKSTARR_API_KEY: '', TRICKSTARR_SECRETS_DIR: place },
      });
    },
    /** Adds the example with Prometheus. `up` starts it. */
    monitor: () => {
      monitoring = true;
      writeFiles();
    },
    startOutside: async () => {
      compose(['up', '-d', '--no-build', 'source', 'canary', 'proxy']);
      await until('the source', () =>
        source('GET').then(
          () => true,
          () => false,
        ),
      );
      await until('the canary', () =>
        canary('GET').then(
          () => true,
          () => false,
        ),
      );
    },
    /** Creates the container if its settings have changed, starts it, and returns the milliseconds until it is ready. */
    start: async ({ services = [], profile = [] } = {}) => {
      compose([...profile, 'create', '--no-build', 'trickstarr', ...services]);
      if (services.length > 0) compose([...profile, 'up', '-d', '--no-build', ...services]);
      const started = performance.now();
      compose(['start', 'trickstarr']);
      await until(
        'the service',
        async () => {
          const response = await request('/readyz', { timeoutMs: 1000 }).catch(() => undefined);
          if (response?.status === 200) return true;
          const { State: state } = world.inspect();
          assert.equal(state.Running, true, `it has ended: ${world.logs().slice(-2000)}`);
          return false;
        },
        { everyMs: 20 },
      );
      return performance.now() - started;
    },
    /** Starts it when it must not work, and returns its exit code and its log. */
    startFailing: async () => {
      compose(['up', '-d', '--no-build', 'trickstarr']);
      const since = new Date(world.inspect().State.StartedAt).toISOString();
      await until('the refusal', () => !world.inspect().State.Running);
      return {
        code: world.inspect().State.ExitCode,
        output: docker(['logs', '--since', since, world.container()]).output,
      };
    },
    /**
     * Returns the milliseconds it took. The container must have ended by itself and without an error. The flag of the
     * kernel is for any process in it, also for a page that was ended earlier.
     */
    stop: async ({ oomKilled = false } = {}) => {
      const started = performance.now();
      compose(['stop', 'trickstarr']);
      const ms = performance.now() - started;
      const { State: state } = world.inspect();
      assert.deepEqual(
        [state.ExitCode, state.OOMKilled],
        [0, oomKilled],
        world.logs().slice(-2000),
      );
      return ms;
    },
    close: () => {
      compose(['--profile', 'redis', 'down', '--volumes', '--timeout', '1'], { status: null });
      rmSync(directory, { recursive: true, force: true });
    },
  };
  return world;
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** The server's own process: the only child of the init process. */
export const SERVER_STATUS = 'cat /proc/$(cat /proc/1/task/1/children | cut -d" " -f1)/status';
