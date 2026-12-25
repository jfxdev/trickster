// Proves that the packed SDK and toolkit work outside the workspace, and that a bundled
// plugin, with its own SDK copy, registers with the built server. Run `pnpm build` first.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

const work = mkdtempSync(join(tmpdir(), 'trickster-pack-'));
try {
  const tarballs = join(work, 'tarballs');
  const consumer = join(work, 'consumer');

  for (const name of ['sdk', 'provider-testing']) {
    run('pnpm', ['pack', '--pack-destination', tarballs], join(repository, 'packages', name));
  }
  const tarball = (prefix) => {
    const found = readdirSync(tarballs).find((file) => file.startsWith(prefix));
    assert.ok(found, `missing tarball ${prefix}`);
    const listing = run('tar', ['-tzf', join(tarballs, found)], work).split('\n');
    assert.ok(listing.includes('package/LICENSE'), `${found} has no LICENSE`);
    assert.ok(listing.includes('package/dist/index.d.ts'), `${found} has no declarations`);
    for (const file of listing) {
      assert.doesNotMatch(file, /^package\/(src|tests)\/|tsbuildinfo/, `${found} ships ${file}`);
    }
    return `file:${join(tarballs, found)}`;
  };
  const sdk = tarball('trickster-sdk-');
  const toolkit = tarball('trickster-provider-testing-');

  cpSync(join(repository, 'tests/external-consumer'), consumer, { recursive: true });
  const root = readJson(join(repository, 'package.json'));
  const pinned = (name) => root.devDependencies[name];
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'external-provider',
      private: true,
      type: 'module',
      dependencies: { '@trickster/provider-testing': toolkit, '@trickster/sdk': sdk },
      devDependencies: {
        '@types/node': pinned('@types/node'),
        esbuild: pinned('esbuild'),
        typescript: pinned('typescript'),
      },
    }),
  );
  writeFileSync(
    join(consumer, 'pnpm-workspace.yaml'),
    // The toolkit depends on the SDK, which is not published yet.
    `packages: ['.']\noverrides:\n  '@trickster/sdk': '${sdk}'\nignoredBuiltDependencies: [esbuild]\n`,
  );
  run('pnpm', ['install', '--prefer-offline', '--no-frozen-lockfile'], consumer);
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], consumer);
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

  const output = readJson(join(consumer, 'meta.json')).outputs['plugin.mjs'];
  assert.deepEqual(
    output.imports.filter((entry) => !entry.path.startsWith('node:')),
    [],
    'the plugin bundle must be self-contained',
  );
  process.stdout.write(run(process.execPath, ['check.mjs'], consumer));

  const server = await import(pathToFileURL(join(repository, 'apps/server/dist/index.js')).href);
  const host = await import(pathToFileURL(join(repository, 'packages/sdk/dist/index.js')).href);
  const { default: plugin } = await import(pathToFileURL(join(consumer, 'plugin.mjs')).href);

  const registry = await server.createProviderRegistry({
    loader: server.staticProviderLoader([plugin]),
    settings: { external: { enabled: true } },
    validator: server.ajvConfigValidator,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const entry = registry.require('external');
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
  console.log('Pack smoke test: ok');
} finally {
  rmSync(work, { recursive: true, force: true });
}
