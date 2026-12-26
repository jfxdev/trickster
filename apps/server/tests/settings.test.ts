import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { API_CEILINGS, DEFAULT_API } from '../src/application/admission/settings.js';
import { CACHE_CEILINGS, DEFAULT_CACHE } from '../src/application/cache/settings.js';
import { DEFAULT_LIMITS, LIMIT_CEILINGS } from '../src/application/network/limits.js';
import {
  DEFAULT_PLUGIN_STORE,
  PLUGIN_STORE_CEILINGS,
} from '../src/application/plugins/settings.js';
import { MAX_FEED_TITLES, NO_FEED } from '../src/application/search/feed.js';
import { DEFAULT_RANKING, WEIGHT_BOUNDS } from '../src/application/ranking/settings.js';
import { DEFAULT_RESOLUTION } from '../src/application/resolution/settings.js';
import { DEFAULT_SEARCH, SEARCH_CEILINGS } from '../src/application/search/settings.js';
import { AppError } from '../src/domain/errors.js';
import { loadSettings } from '../src/infrastructure/config.js';
import { ajvConfigValidator } from '../src/infrastructure/config-validator.js';
import { loadSecrets } from '../src/infrastructure/secrets.js';
import { API_KEY, ENV, PASSWORD } from '../../../tests/support/env.js';

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-config-'));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function file(name: string, content: string): NodeJS.ProcessEnv {
  const path = join(directory, name);
  writeFileSync(path, content);
  return { TRICKSTARR_CONFIG_FILE: path };
}

describe('secrets', () => {
  it('loads and compares without exposing values', () => {
    const secrets = loadSecrets(ENV);
    expect(secrets.apiKey.matches(API_KEY)).toBe(true);
    expect(secrets.apiKey.matches(PASSWORD)).toBe(false);
    expect(secrets.password.matches(PASSWORD)).toBe(true);
    const printed = `${String(secrets.apiKey)} ${JSON.stringify(secrets)} ${inspect(secrets)}`;
    expect(printed).toContain('[REDACTED]');
    expect(printed).not.toContain(API_KEY);
    expect(printed).not.toContain(PASSWORD);
  });

  it.each([
    ['missing', {}, 'TRICKSTARR_PASSWORD is required'],
    ['a short password', { TRICKSTARR_PASSWORD: 'short' }, 'at least 12'],
    ['a short key', { TRICKSTARR_API_KEY: 'abc123' }, 'at least 32'],
    ['a key with spaces', { TRICKSTARR_API_KEY: `${API_KEY} x` }, 'invalid characters'],
    ['an oversized password', { TRICKSTARR_PASSWORD: 'abcde'.repeat(60) }, 'invalid characters'],
    ['a placeholder', { TRICKSTARR_PASSWORD: 'changeme-please-now' }, 'insecure default'],
    ['the name of the project', { TRICKSTARR_PASSWORD: 'trickstarr-2026' }, 'insecure default'],
    ['the former name', { TRICKSTARR_PASSWORD: 'trickster-2026' }, 'insecure default'],
    ['a repeated character', { TRICKSTARR_API_KEY: 'a'.repeat(40) }, 'insecure default'],
    ['equal secrets', { TRICKSTARR_PASSWORD: API_KEY }, 'must differ'],
  ])('rejects %s', (name, override, message) => {
    const env = name === 'missing' ? {} : { ...ENV, ...override };
    expect(() => loadSecrets(env)).toThrow(message);
  });
});

describe('secrets from files', () => {
  const secretFile = (name: string, content: string) => {
    const path = join(directory, name);
    writeFileSync(path, content);
    return path;
  };
  /** Compose passes a variable that is not set as an empty one. */
  const only = (files: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    TRICKSTARR_PASSWORD: '',
    TRICKSTARR_API_KEY: '',
    TRICKSTARR_REDIS_URL: '',
    ...files,
  });
  const failureOf = (env: NodeJS.ProcessEnv): readonly string[] => {
    try {
      loadSecrets(env);
    } catch (error) {
      if (error instanceof AppError) return error.issues;
    }
    throw new Error('the secrets were accepted');
  };

  it.each([
    ['no line break', ''],
    ['a line break', '\n'],
    ['a line break of Windows', '\r\n'],
  ])('are read with %s at the end', (_name, end) => {
    const secrets = loadSecrets(
      only({
        TRICKSTARR_PASSWORD_FILE: secretFile('password', `${PASSWORD}${end}`),
        TRICKSTARR_API_KEY_FILE: secretFile('key', `${API_KEY}${end}`),
        TRICKSTARR_REDIS_URL_FILE: secretFile('redis', `redis://:pw@cache:6379${end}`),
      }),
    );
    expect(secrets.password.matches(PASSWORD)).toBe(true);
    expect(secrets.apiKey.matches(API_KEY)).toBe(true);
    expect(secrets.redisUrl).toBe('redis://:pw@cache:6379');
  });

  it('can be combined with variables, one way for each secret', () => {
    const TRICKSTARR_API_KEY_FILE = secretFile('key', API_KEY);
    const env = { ...ENV, TRICKSTARR_API_KEY: undefined, TRICKSTARR_API_KEY_FILE };
    expect(loadSecrets(env).apiKey.matches(API_KEY)).toBe(true);
    expect(failureOf({ ...ENV, TRICKSTARR_API_KEY_FILE })).toEqual([
      'TRICKSTARR_API_KEY and TRICKSTARR_API_KEY_FILE must not both be set',
    ]);
  });

  it('have to meet the same rules', () => {
    const load = (content: string) =>
      failureOf({
        ...ENV,
        TRICKSTARR_API_KEY: '',
        TRICKSTARR_API_KEY_FILE: secretFile('key', content),
      });
    expect(load('short')).toEqual(['TRICKSTARR_API_KEY must have at least 32 characters']);
    // Only one line break is taken off, and nothing else is trimmed.
    expect(load(`${API_KEY}\n\n`)).toEqual(['TRICKSTARR_API_KEY has invalid characters or length']);
    expect(load(`${API_KEY} \n`)).toEqual(['TRICKSTARR_API_KEY has invalid characters or length']);
    expect(load(PASSWORD.repeat(2))).toEqual([
      'TRICKSTARR_API_KEY has invalid characters or length',
    ]);
  });

  it('are refused if unusable, without the path', () => {
    const pipe = join(directory, 'pipe');
    execFileSync('mkfifo', [pipe]);
    const load = (path: string) =>
      failureOf({ ...ENV, TRICKSTARR_API_KEY: '', TRICKSTARR_API_KEY_FILE: path });
    expect(load(secretFile('empty', '\n'))).toEqual([
      'TRICKSTARR_API_KEY_FILE names an empty file',
    ]);
    expect(load(secretFile('large', 'x'.repeat(4097)))).toEqual([
      'TRICKSTARR_API_KEY_FILE names a file that is too large',
    ]);
    for (const path of [directory, pipe]) {
      expect(load(path)).toEqual(['TRICKSTARR_API_KEY_FILE does not name a regular file']);
    }
    // As if the secret itself had been put there.
    expect(load(API_KEY)).toEqual(['TRICKSTARR_API_KEY_FILE names a file that cannot be read']);
  });

  it('reports the problems of all files at once', () => {
    expect(
      failureOf(
        only({
          TRICKSTARR_PASSWORD_FILE: join(directory, 'none'),
          TRICKSTARR_REDIS_URL_FILE: secretFile('redis', 'http://hunter2'),
        }),
      ),
    ).toEqual([
      'TRICKSTARR_PASSWORD_FILE names a file that cannot be read',
      'TRICKSTARR_API_KEY is required',
      'TRICKSTARR_REDIS_URL must be a redis:// or rediss:// URL',
    ]);
  });
});

describe('secrets of the search', () => {
  const load = (url: string) => loadSecrets({ ...ENV, TRICKSTARR_REDIS_URL: url });

  it('derives a key per purpose that follows the secret', () => {
    const { apiKey } = loadSecrets(ENV);
    expect(apiKey.deriveKey('a')).toHaveLength(32);
    expect(apiKey.deriveKey('a')).toEqual(loadSecrets(ENV).apiKey.deriveKey('a'));
    expect(apiKey.deriveKey('a')).not.toEqual(apiKey.deriveKey('b'));
    const rotated = loadSecrets({ ...ENV, TRICKSTARR_API_KEY: `${API_KEY}x` });
    expect(apiKey.deriveKey('a')).not.toEqual(rotated.apiKey.deriveKey('a'));
  });

  it('accepts a Redis URL', () => {
    expect(loadSecrets(ENV)).not.toHaveProperty('redisUrl');
    expect(load('')).not.toHaveProperty('redisUrl');
    for (const url of ['redis://cache:6379', 'rediss://user:pw@cache.example:6380/2']) {
      expect(load(url).redisUrl).toBe(url);
    }
  });

  it.each([
    'cache:6379',
    'http://cache',
    'redis://',
    'redis://cache/db',
    'redis://user:50%@cache',
    'redis://%:41@cache',
    'redis://cache?x=hunter2',
  ])('rejects %s as a Redis URL without repeating it', (url) => {
    expect(() => load(url)).toThrow('TRICKSTARR_REDIS_URL must be');
    expect(() => load(url)).not.toThrow('hunter2');
  });
});

describe('limits of search and cache', () => {
  const load = (section: string) => loadSettings(file('limits.yaml', `version: 1\n${section}`));

  it('can be changed one at a time', () => {
    expect(load('search: { concurrency: 2 }').search).toEqual({
      ...DEFAULT_SEARCH,
      concurrency: 2,
    });
    expect(load('cache: { searchTtlSeconds: 0 }').cache).toEqual({
      ...DEFAULT_CACHE,
      searchTtlSeconds: 0,
    });
  });

  it('stay within their ceilings', () => {
    for (const [name, ceiling] of Object.entries<number>({ ...SEARCH_CEILINGS })) {
      expect(() => load(`search: { ${name}: ${String(ceiling + 1)} }`)).toThrow(`search.${name}`);
    }
    for (const [name, ceiling] of Object.entries<number>({ ...CACHE_CEILINGS })) {
      expect(() => load(`cache: { ${name}: ${String(ceiling + 1)} }`)).toThrow(`cache.${name}`);
    }
    expect(() => load('search: { maxDepth: 0 }')).toThrow('search.maxDepth');
    expect(() => load('cache: { maxBytes: 0 }')).toThrow('cache.maxBytes');
    expect(() => load('providers: { a: { priority: 101 } }')).toThrow('priority');
  });
});

describe('ranking weights', () => {
  const load = (weights: string) =>
    loadSettings(file('ranking.yaml', `version: 1\nranking: { weights: ${weights} }`));

  it('can be changed one at a time', () => {
    expect(load('{ availability: 0, title: 80 }').ranking.weights).toEqual({
      ...DEFAULT_RANKING.weights,
      availability: 0,
      title: 80,
    });
  });

  it('stay within their bounds', () => {
    for (const [name, { min, max }] of Object.entries(WEIGHT_BOUNDS)) {
      for (const value of [min - 1, max + 1, max - 0.5, '.nan', '.inf', 'high']) {
        expect(() => load(`{ ${name}: ${String(value)} }`)).toThrow(`ranking.weights.${name}`);
      }
      const extremes = load(`{ ${name}: ${String(min)} }`).ranking.weights;
      expect(extremes).toHaveProperty(name, min);
    }
    expect(() => load('{ infoHash: 1 }')).toThrow('ranking.weights');
    const { title, availability, priority, completeness } = WEIGHT_BOUNDS;
    expect(title.min).toBeGreaterThan(availability.max + priority.max + completeness.max);
  });
});

describe('titles for Torznab', () => {
  const load = (feed: string) =>
    loadSettings(file('feed.yaml', `version: 1\ntorznab: { feed: ${feed} }`)).torznab.feed;

  it('are taken by category', () => {
    expect(load('{ movie: [ " Reel " ], game: [Maze, Coil] }')).toEqual({
      movie: ['Reel'],
      series: [],
      game: ['Maze', 'Coil'],
    });
  });

  it.each([
    ['too many', `{ movie: [${Array(MAX_FEED_TITLES + 1).join('x, ')}x] }`],
    ['empty ones', '{ movie: [" "] }'],
    ['too long ones', `{ movie: [${'x'.repeat(201)}] }`],
    ['an unknown category', '{ music: [x] }'],
  ])('are refused at startup if there are %s', (_name, feed) => {
    expect(() => load(feed)).toThrow('torznab.feed');
  });
});

describe('settings', () => {
  it('has safe defaults', () => {
    expect(loadSettings({})).toEqual({
      safeMode: false,
      server: {
        host: '127.0.0.1',
        port: 8080,
        publicUrl: undefined,
        trustedProxies: [],
        allowInsecureHttp: false,
      },
      api: DEFAULT_API,
      logging: { level: 'info' },
      scraper: DEFAULT_LIMITS,
      search: DEFAULT_SEARCH,
      ranking: DEFAULT_RANKING,
      torznab: { feed: NO_FEED },
      resolution: DEFAULT_RESOLUTION,
      cache: DEFAULT_CACHE,
      plugins: { directory: undefined, allow: [] },
      pluginStore: { mode: 'manual', dataDirectory: '/data', limits: DEFAULT_PLUGIN_STORE },
      providers: {},
    });
    expect(loadSettings({ TRICKSTARR_CONFIG_FILE: '', TRICKSTARR_PORT: '' }).server.port).toBe(
      8080,
    );
  });

  it('reads the file, and the environment takes precedence', () => {
    const env = file(
      'full.yaml',
      [
        'version: 1',
        'server: { host: 0.0.0.0, port: 9000 }',
        'logging: { level: debug }',
        'providers:',
        '  mock: { enabled: true, config: { maxResults: 2 } }',
        '  other: { priority: -5 }',
      ].join('\n'),
    );
    expect(loadSettings(env)).toEqual({
      safeMode: false,
      server: {
        host: '0.0.0.0',
        port: 9000,
        publicUrl: undefined,
        trustedProxies: [],
        allowInsecureHttp: false,
      },
      api: DEFAULT_API,
      logging: { level: 'debug' },
      scraper: DEFAULT_LIMITS,
      search: DEFAULT_SEARCH,
      ranking: DEFAULT_RANKING,
      torznab: { feed: NO_FEED },
      resolution: DEFAULT_RESOLUTION,
      cache: DEFAULT_CACHE,
      plugins: { directory: undefined, allow: [] },
      pluginStore: { mode: 'manual', dataDirectory: '/data', limits: DEFAULT_PLUGIN_STORE },
      providers: {
        mock: { enabled: true, priority: 0, config: { maxResults: 2 } },
        other: { enabled: false, priority: -5 },
      },
    });
    const overridden = loadSettings({
      ...env,
      TRICKSTARR_HOST: '::1',
      TRICKSTARR_PORT: '1234',
      TRICKSTARR_LOG_LEVEL: 'warn',
    });
    expect(overridden.server).toMatchObject({ host: '::1', port: 1234 });
    expect(overridden.logging.level).toBe('warn');
  });

  it('reads how clients and proxies reach the service, and the environment wins', () => {
    const env = file(
      'proxy.yaml',
      'version: 1\nserver: { publicUrl: "https://a.example/x/", trustedProxies: [10.0.0.0/8, "::1"] }',
    );
    expect(loadSettings(env).server).toMatchObject({
      publicUrl: 'https://a.example/x',
      trustedProxies: ['10.0.0.0/8', '::1'],
    });
    const overridden = loadSettings({
      ...env,
      TRICKSTARR_PUBLIC_URL: 'http://192.0.2.1:8080',
      TRICKSTARR_TRUSTED_PROXIES: ' 172.18.0.2, fd00::/8 ',
    });
    expect(overridden.server).toMatchObject({
      publicUrl: 'http://192.0.2.1:8080',
      trustedProxies: ['172.18.0.2', 'fd00::/8'],
    });
  });

  it.each([
    'a.example',
    'ftp://a.example',
    'javascript:alert(1)',
    'https://user:hunter2@a.example',
    'https://a.example/?key=hunter2',
    'https://a.example/#x',
    'https://a.example/a b',
  ])('rejects the public URL %s without repeating it', (url) => {
    const load = () => loadSettings({ TRICKSTARR_PUBLIC_URL: url });
    expect(load).toThrow('TRICKSTARR_PUBLIC_URL');
    expect(load).not.toThrow('hunter2');
  });

  it.each(['true', '*', '1', 'proxy.example', 'loopback', '0.0.0.0/0', '::/0', '10.0.0.0/33'])(
    'rejects %s as a trusted proxy',
    (proxy) => {
      expect(() => loadSettings({ TRICKSTARR_TRUSTED_PROXIES: proxy })).toThrow(
        'TRICKSTARR_TRUSTED_PROXIES',
      );
    },
  );

  it.each(Object.entries<number>({ ...API_CEILINGS }))('bounds api.%s', (name, ceiling: number) => {
    const read = (value: number) =>
      loadSettings(file('api.yaml', `version: 1\napi: { ${name}: ${String(value)} }`)).api;
    expect(read(ceiling)).toEqual({ ...DEFAULT_API, [name]: ceiling });
    expect(() => read(ceiling + 1)).toThrow(`api.${name}`);
    expect(() => read(0)).toThrow(`api.${name}`);
  });

  it('bounds how long the ID of a release can be resolved', () => {
    const read = (seconds: number) =>
      loadSettings(
        file(
          'resolution.yaml',
          `version: 1\nresolution: { referenceTtlSeconds: ${String(seconds)} }`,
        ),
      ).resolution.referenceTtlSeconds;
    expect(read(60)).toBe(60);
    expect(() => read(0)).toThrow('resolution.referenceTtlSeconds');
    expect(() => read(604_801)).toThrow('resolution.referenceTtlSeconds');
  });

  it('lets operators in without TLS only if told so explicitly', () => {
    const env = file('insecure.yaml', 'version: 1\nserver: { allowInsecureHttp: true }');
    expect(loadSettings(env).server.allowInsecureHttp).toBe(true);
    const read = (value: string, more = {}) =>
      loadSettings({ ...more, TRICKSTARR_ALLOW_INSECURE_HTTP: value }).server.allowInsecureHttp;
    expect(read('true')).toBe(true);
    expect(read('false', env)).toBe(false);
    for (const value of ['1', 'yes', 'TRUE']) {
      expect(() => read(value)).toThrow('TRICKSTARR_ALLOW_INSECURE_HTTP');
    }
  });

  it.each([
    [{ TRICKSTARR_PORT: '70000' }, 'TRICKSTARR_PORT'],
    [{ TRICKSTARR_PORT: '8e3' }, 'TRICKSTARR_PORT'],
    [{ TRICKSTARR_LOG_LEVEL: 'loud' }, 'TRICKSTARR_LOG_LEVEL'],
    [{ TRICKSTARR_CONFIG_FILE: join(directory, 'absent.yaml') }, 'cannot be read'],
  ])('rejects the environment %j', (env, message) => {
    expect(() => loadSettings(env)).toThrow(message);
  });

  it('reads the plugin allowlist, and the environment overrides the directory', () => {
    const digest = 'a'.repeat(64);
    const env = file(
      'plugins.yaml',
      [
        'version: 1',
        'plugins:',
        '  directory: /from/file',
        '  allow:',
        `    - { id: one, path: one/1.0.0, manifestSha256: ${digest}, artifactSha256: ${digest} }`,
      ].join('\n'),
    );
    const allow = [
      { id: 'one', path: 'one/1.0.0', manifestSha256: digest, artifactSha256: digest },
    ];
    expect(loadSettings(env).plugins).toEqual({ directory: '/from/file', allow });
    expect(loadSettings({ ...env, TRICKSTARR_PLUGIN_DIR: '/from/env' }).plugins).toEqual({
      directory: '/from/env',
      allow,
    });
  });

  it('uses the manual mode unless told otherwise', () => {
    expect(loadSettings({}).pluginStore).toEqual({
      mode: 'manual',
      dataDirectory: '/data',
      limits: DEFAULT_PLUGIN_STORE,
    });
    const env = file(
      'managed.yaml',
      'version: 1\ndata: { directory: /from/file }\nplugins: { mode: managed, store: { maxPlugins: 3 } }\nproviders: { one: { priority: 5 } }',
    );
    expect(loadSettings(env)).toMatchObject({
      pluginStore: {
        mode: 'managed',
        dataDirectory: '/from/file',
        limits: { ...DEFAULT_PLUGIN_STORE, maxPlugins: 3 },
      },
      providers: { one: { enabled: false, priority: 5 } },
    });
    expect(
      loadSettings({ ...env, TRICKSTARR_DATA_DIR: '/from/env', TRICKSTARR_PLUGIN_MODE: 'manual' }),
    ).toMatchObject({ pluginStore: { mode: 'manual', dataDirectory: '/from/env' } });
    expect(() => loadSettings({ TRICKSTARR_PLUGIN_MODE: 'declarative' })).toThrow(
      'plugins.desired',
    );
  });

  it.each(Object.entries<number>({ ...PLUGIN_STORE_CEILINGS }))(
    'caps the store limit %s',
    (name, ceiling) => {
      const load = (value: number) =>
        loadSettings(
          file('s.yaml', `version: 1\nplugins: { store: { ${name}: ${String(value)} } }`),
        );
      expect(load(ceiling).pluginStore.limits).toMatchObject({ [name]: ceiling });
      expect(() => load(ceiling + 1)).toThrow(`plugins.store.${name}`);
      expect(() => load(0)).toThrow(`plugins.store.${name}`);
    },
  );

  const declaration = {
    id: 'sample',
    version: '1.0.0',
    trusted: true,
    enabled: true,
    archiveDigest: 'a'.repeat(64),
    manifestSha256: 'b'.repeat(64),
    artifactSha256: 'c'.repeat(64),
    source: { type: 'local', path: 'fixtures/sample.tgz' },
  };

  const declare = (
    desired: readonly unknown[],
    plugins: Record<string, unknown> = {},
    providers: Record<string, unknown> = {},
  ) =>
    loadSettings(
      file(
        'declaration.yaml',
        JSON.stringify({
          version: 1,
          plugins: { mode: 'declarative', bundleDirectory: '/bundles', desired, ...plugins },
          providers,
        }),
      ),
    );

  it('requires an explicit list and permits an empty declaration', () => {
    expect(declare([])).toMatchObject({
      pluginStore: { mode: 'declarative' },
      declaration: { desired: [], bundleDirectory: '/bundles' },
    });
    expect(declare([declaration]).declaration?.desired).toEqual([declaration]);
    expect(() => declare([declaration, declaration])).toThrow('unique plugin IDs');
    expect(() => declare([declaration], { bundleDirectory: undefined })).toThrow('bundleDirectory');
    expect(() => declare([], { mode: 'manual' })).toThrow('only allowed in declarative mode');
    expect(() => declare([], { mode: 'managed' })).toThrow('only allowed in declarative mode');
    expect(() => declare([], { directory: '/manual' })).toThrow('plugins.directory');
    expect(() => declare([], {}, { sample: { enabled: false } })).toThrow(
      'providers.sample.enabled',
    );
  });

  it.each([
    { version: 'latest' },
    { version: '^1.0.0' },
    { source: { type: 'npm', package: 'sample', version: 'latest' } },
    {
      source: {
        type: 'github',
        repository: 'owner/repo',
        tag: 'v1',
        asset: 'plugin.tgz',
        url: 'https://example.com',
      },
    },
    { source: { type: 'local', path: '../sample.tgz' } },
    { source: { type: 'local', path: '/sample.tgz' } },
    { trusted: false },
    { archiveDigest: 'missing' },
    { manifestSha256: 'a' },
    { artifactSha256: 'b' },
  ])('rejects an unpinned or unsafe declaration %j', (override) => {
    expect(() => declare([{ ...declaration, ...override }])).toThrow('plugins.desired');
  });

  it('refuses a second opinion about managed plugins', () => {
    const digests = `manifestSha256: ${'a'.repeat(64)}, artifactSha256: ${'a'.repeat(64)}`;
    const load = (content: string, env: NodeJS.ProcessEnv = {}) =>
      loadSettings({
        ...file('mixed.yaml', `version: 1\n${content}`),
        TRICKSTARR_PLUGIN_MODE: 'managed',
        ...env,
      });
    expect(() => load('', { TRICKSTARR_PLUGIN_DIR: '/plugins' })).toThrow('TRICKSTARR_PLUGIN_DIR');
    expect(() => load('plugins: { directory: /plugins }')).toThrow('plugins.directory');
    expect(() => load(`plugins: { allow: [{ id: one, ${digests} }] }`)).toThrow('plugins.allow');
    for (const enabled of ['true', 'false']) {
      expect(() => load(`providers: { one: { enabled: ${enabled} } }`)).toThrow(
        'providers.one.enabled',
      );
    }
  });

  it.each([
    ['a missing digest', `{ id: one, manifestSha256: ${'a'.repeat(64)} }`],
    ['a short digest', `{ id: one, manifestSha256: abc, artifactSha256: ${'a'.repeat(64)} }`],
    [
      'a bad ID',
      `{ id: ../x, manifestSha256: ${'a'.repeat(64)}, artifactSha256: ${'a'.repeat(64)} }`,
    ],
  ])('rejects an allowlist entry with %s', (_name, entry) => {
    const env = file('entry.yaml', `version: 1\nplugins: { allow: [${entry}] }`);
    expect(() => loadSettings(env)).toThrow('plugins.allow.0');
  });

  it.each([
    ['version.yaml', 'version: 2', 'version'],
    ['unknown.yaml', 'version: 1\ntypo: true', 'typo'],
    ['id.yaml', 'version: 1\nproviders: { Bad_ID: {} }', 'providers'],
    ['empty.yaml', '', 'expected object'],
    ['large.yaml', `version: 1\n#${'x'.repeat(300_000)}`, 'too large'],
  ])('rejects %s', (name, content, message) => {
    expect(() => loadSettings(file(name, content))).toThrow(message);
  });

  it('lets the operator change limits within their ceilings', () => {
    const env = file(
      'limits.yaml',
      'version: 1\nscraper: { queueSize: 0, requestsPerSecond: 0.5, deadlineMs: 1000 }',
    );
    expect(loadSettings(env).scraper).toEqual({
      ...DEFAULT_LIMITS,
      queueSize: 0,
      requestsPerSecond: 0.5,
      deadlineMs: 1000,
    });
  });

  it.each([
    ...Object.entries(LIMIT_CEILINGS).map(([name, ceiling]) => [name, Number(ceiling) + 1]),
    ['httpConcurrency', 0],
    ['browserContexts', 1.5],
    ['requestsPerSecond', 0],
    ['browsers', 2],
  ])('rejects the limit %s: %s', (name, value) => {
    const env = file('limit.yaml', `version: 1\nscraper: { ${String(name)}: ${String(value)} }`);
    expect(() => loadSettings(env)).toThrow('scraper');
  });

  it('does not echo file content when the YAML is broken', () => {
    const env = file('broken.yaml', 'version: 1\nsecret: "hunter2-value');
    expect(() => loadSettings(env)).toThrow('not valid YAML');
    expect(() => loadSettings(env)).not.toThrow('hunter2');
  });
});

describe('configuration validator', () => {
  const schema = {
    type: 'object',
    properties: { key: { type: 'string', minLength: 5 } },
  };

  it('does not report configuration values', () => {
    const result = ajvConfigValidator.validate(schema, { key: 'abc' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('abc');
  });

  it('rejects non-JSON input and unusable schemas', () => {
    expect(ajvConfigValidator.validate(schema, { key: Number.NaN }).ok).toBe(false);
    expect(ajvConfigValidator.validate({ type: 'object', nope: 1 }, {}).ok).toBe(false);
    expect(ajvConfigValidator.validate({ type: 'object', required: ['a'] }, {}).ok).toBe(false);
  });
});
