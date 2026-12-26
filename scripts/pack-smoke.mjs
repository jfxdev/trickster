// Proves that the packed SDK and toolkit work outside the workspace, and that the built server
// loads the resulting plugin, with its own SDK copy, from a read-only plugin directory and takes it
// from a search to a verified artifact. Run `pnpm build` first.
//   pack-smoke.mjs               packs both packages itself
//   pack-smoke.mjs <directory>   uses the tarballs there, which are the ones to be published
//   pack-smoke.mjs npm           installs the current versions from npm, as everybody else would
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWorld, STEPS } from '../tests/support/external-acceptance.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const [source] = process.argv.slice(2);
const fromNpm = source === 'npm';
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

const work = mkdtempSync(join(tmpdir(), 'trickstarr-pack-'));
const plugins = join(work, 'plugins');
const installed = join(plugins, 'external');
try {
  const tarballs = source === undefined || fromNpm ? join(work, 'tarballs') : resolve(source);
  const consumer = join(work, 'consumer');

  if (source === undefined) {
    for (const name of ['sdk', 'provider-testing']) {
      run('pnpm', ['pack', '--pack-destination', tarballs], join(repository, 'packages', name));
    }
  }
  const tarball = (prefix) => {
    const all = readdirSync(tarballs).filter((file) => file.startsWith(prefix));
    // Left behind by an earlier version. Which one is meant, only a person can say.
    assert.equal(
      all.length,
      1,
      `one tarball ${prefix} is needed, found: ${all.join(', ') || 'none'}`,
    );
    const [found] = all;
    const listing = run('tar', ['-tzf', join(tarballs, found)], work).split('\n');
    assert.ok(listing.includes('package/LICENSE'), `${found} has no LICENSE`);
    assert.ok(listing.includes('package/dist/index.d.ts'), `${found} has no declarations`);
    for (const file of listing) {
      assert.doesNotMatch(file, /^package\/(src|tests)\/|tsbuildinfo/, `${found} ships ${file}`);
    }
    return `file:${join(tarballs, found)}`;
  };
  const versionOf = (name) => readJson(join(repository, 'packages', name, 'package.json')).version;
  const sdk = fromNpm ? versionOf('sdk') : tarball('trickstarr-sdk-');
  const toolkit = fromNpm ? versionOf('provider-testing') : tarball('trickstarr-provider-testing-');

  cpSync(join(repository, 'tests/external-consumer'), consumer, { recursive: true });
  const root = readJson(join(repository, 'package.json'));
  const pinned = (name) => root.devDependencies[name];
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'external-provider',
      private: true,
      type: 'module',
      dependencies: { '@trickstarr/provider-testing': toolkit, '@trickstarr/sdk': sdk },
      devDependencies: {
        '@types/node': pinned('@types/node'),
        esbuild: pinned('esbuild'),
        typescript: pinned('typescript'),
      },
    }),
  );
  writeFileSync(
    join(consumer, 'pnpm-workspace.yaml'),
    // The toolkit depends on the SDK by its version, which npm need not have yet.
    [
      `packages: ['.']`,
      ...(fromNpm ? [] : ['overrides:', `  '@trickstarr/sdk': '${sdk}'`]),
      'ignoredBuiltDependencies: [esbuild]\n',
    ].join('\n'),
  );
  run(
    'pnpm',
    ['install', fromNpm ? '--force' : '--prefer-offline', '--no-frozen-lockfile'],
    consumer,
  );
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], consumer);
  const bundle = () =>
    run(
      'pnpm',
      [
        'exec',
        'esbuild',
        'plugin.ts',
        '--bundle',
        '--platform=node',
        '--format=esm',
        '--outfile=plugin.mjs',
        '--metafile=meta.json',
        '--log-level=warning',
      ],
      consumer,
    );
  bundle();

  const output = readJson(join(consumer, 'meta.json')).outputs['plugin.mjs'];
  assert.deepEqual(
    output.imports.filter((entry) => !entry.path.startsWith('node:')),
    [],
    'the plugin bundle must be self-contained',
  );
  process.stdout.write(run(process.execPath, ['check.mjs'], consumer));

  const server = await import(pathToFileURL(join(repository, 'apps/server/dist/index.js')).href);
  const host = await import(pathToFileURL(join(repository, 'packages/sdk/dist/index.js')).href);

  // From here on only the two published files matter; the consumer's sources and packages do not.
  mkdirSync(installed, { recursive: true });
  const pin = { id: 'external' };
  for (const [file, digest] of [
    ['manifest.json', 'manifestSha256'],
    ['plugin.mjs', 'artifactSha256'],
  ]) {
    copyFileSync(join(consumer, file), join(installed, file));
    chmodSync(join(installed, file), 0o444);
    pin[digest] = createHash('sha256')
      .update(readFileSync(join(installed, file)))
      .digest('hex');
  }
  for (const directory of [installed, plugins]) chmodSync(directory, 0o555);
  const load = (overrides = {}) =>
    server.registerProviders({
      loader: server.directoryProviderLoader({
        directory: plugins,
        allow: [{ ...pin, ...overrides }],
      }),
      settings: { external: { enabled: true } },
      validator: server.ajvConfigValidator,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });

  await assert.rejects(load({ artifactSha256: '0'.repeat(64) }), (reason) => {
    assert.ok(reason instanceof server.PluginError);
    assert.deepEqual(
      reason.problems.map(({ code }) => code),
      ['DIGEST_MISMATCH'],
    );
    return true;
  });

  const registration = await load();
  const entry = registration.executables.get('external');
  const query = host.searchQuerySchema.parse({ category: 'game', title: 'reel' });
  const error = await entry.provider
    .search(query, {
      signal: new AbortController().signal,
      clock: { now: () => 0 },
      deadline: 1,
    })
    .then(
      () => assert.fail('the search should have failed'),
      (reason) => reason,
    );
  assert.equal(error instanceof host.ProviderError, false, 'the plugin should carry its own SDK');
  assert.equal(host.isProviderError(error), true, 'the host must still recognize the error');
  assert.equal(error.code, 'UNSUPPORTED_CAPABILITY');
  assert.match(error.stack, /trickstarr-plugin:external/);
  assert.doesNotMatch(error.stack, /base64/, 'a stack trace must not repeat the bundle');

  // The same plugin behind the server's own execution boundary.
  const executor = server.createInProcessExecutor({
    registration,
    contexts: {
      clock: { now: Date.now },
      logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
      scrapers: { create: () => ({}) },
    },
  });
  const [{ manifest }] = executor.providers();
  const call = { signal: new AbortController().signal, timeoutMs: 1000 };
  const health = await executor.health(manifest, call);
  assert.equal(health.ok && health.value.status, 'healthy');
  const refused = await executor.search(manifest, query, call);
  assert.deepEqual(
    { ...refused, error: refused.error.code },
    {
      ok: false,
      provider: { id: 'external', version: '1.0.0' },
      error: 'UNSUPPORTED_CAPABILITY',
    },
  );
  // And the whole way: search, ranking, pages, resolution, identity, restart, update, refusal.
  const { createFixtureScraper } = await import(
    pathToFileURL(join(repository, 'packages/provider-testing/dist/index.js')).href
  );
  const manifestFile = join(consumer, 'manifest.json');
  const original = readJson(manifestFile);
  const directory = join(work, 'acceptance');
  mkdirSync(directory);
  const world = createWorld({
    server,
    createFixtureScraper,
    directory,
    // Another version is another build, as it would be for its author.
    build: async (changes) => {
      writeFileSync(manifestFile, JSON.stringify({ ...original, ...changes }));
      bundle();
      return {
        manifest: readFileSync(manifestFile),
        artifact: readFileSync(join(consumer, 'plugin.mjs')),
      };
    },
  });
  for (const [name, step] of STEPS) {
    await step(world);
    console.log(`Acceptance: ${name}`);
  }
  console.log('Pack smoke test: ok');
} finally {
  // Read-only directories cannot be emptied.
  for (const directory of [plugins, installed]) {
    if (existsSync(directory)) chmodSync(directory, 0o755);
  }
  rmSync(work, { recursive: true, force: true });
}
