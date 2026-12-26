/** Builds the synthetic provider as its author would: outside the workspace, against the packed SDK and toolkit. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const CONFORMANCE = `
import { runProviderChecks } from '@trickstarr/provider-testing';
import provider from './plugin.mjs';
const query = { category: 'movie', title: 'paper', pageSize: 20 };
const items = [{ slug: 'film-1', title: 'Paper', year: 2021, hash: null }];
const at = (page, body) => ({ path: '/search', query: { q: 'paper', page, size: '20', kind: 'movie' }, body });
const results = await runProviderChecks(provider, {
  search: { query, routes: [at('1', JSON.stringify({ items, next: 2 }))] },
  empty: { query, routes: [at('1', '{"items":[]}')] },
  malformed: { query, routes: [at('1', '<html>')] },
  resolve: { routes: [{ path: '/items/film-1.json', body: JSON.stringify({ ...items[0], magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40) }) }] },
  health: { routes: [] },
  pagination: { routes: [at('1', JSON.stringify({ items, next: 2 })), at('2', JSON.stringify({ items: [{ ...items[0], slug: 'film-2' }] }))] },
});
const failed = results.filter(({ status }) => status === 'failed');
if (failed.length > 0) { console.error(failed); process.exit(1); }
console.error('conformance: ' + results.length + ' checks passed');
`;

/** Installs the consumer project in `directory`, once. Needs `pnpm build` and the registry or pnpm's store. */
export function prepareProvider(directory) {
  const run = (command, args, cwd = directory) =>
    execFileSync(command, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  mkdirSync(directory, { recursive: true });
  const tarballs = join(directory, 'tarballs');
  for (const name of ['sdk', 'provider-testing']) {
    run('pnpm', ['pack', '--pack-destination', tarballs], join(repository, 'packages', name));
  }
  const tarball = (prefix) => {
    const file = readdirSync(tarballs).find((name) => name.startsWith(prefix));
    assert.ok(file, `missing tarball ${prefix}`);
    return `file:${join(tarballs, file)}`;
  };
  const sdk = tarball('trickstarr-sdk-');
  cpSync(join(repository, 'tests/acceptance/provider'), directory, { recursive: true });
  cpSync(
    join(repository, 'tests/external-consumer/tsconfig.json'),
    join(directory, 'tsconfig.json'),
  );
  const { devDependencies: pinned } = readJson(join(repository, 'package.json'));
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'acceptance-provider',
      private: true,
      type: 'module',
      dependencies: {
        '@trickstarr/provider-testing': tarball('trickstarr-provider-testing-'),
        '@trickstarr/sdk': sdk,
      },
      devDependencies: {
        '@types/node': pinned['@types/node'],
        esbuild: pinned.esbuild,
        typescript: pinned.typescript,
      },
    }),
  );
  writeFileSync(
    join(directory, 'pnpm-workspace.yaml'),
    `packages: ['.']\noverrides:\n  '@trickstarr/sdk': '${sdk}'\nignoredBuiltDependencies: [esbuild]\n`,
  );
  run('pnpm', ['install', '--prefer-offline', '--no-frozen-lockfile']);
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json']);
  buildPlugin(directory);
  writeFileSync(join(directory, 'check.mjs'), CONFORMANCE);
  run(process.execPath, ['check.mjs']);
}

/** One build: another ID or version is another plugin, with other bytes and digests. `suffix` goes into the code. */
export function buildPlugin(project, changes = {}, suffix = '') {
  const original = readJson(join(repository, 'tests/acceptance/provider/manifest.json'));
  const manifest = Buffer.from(JSON.stringify({ ...original, ...changes }));
  // Several groups build at once, each in a directory of its own below the project that has the packages.
  const work = join(project, `build-${String(process.pid)}`);
  mkdirSync(work, { recursive: true });
  try {
    writeFileSync(join(work, 'manifest.json'), manifest);
    cpSync(join(repository, 'tests/acceptance/provider/plugin.ts'), join(work, 'plugin.ts'));
    execFileSync(
      join(project, 'node_modules/.bin/esbuild'),
      [
        join(work, 'plugin.ts'),
        ...['--bundle', '--platform=node', '--format=esm', '--log-level=warning'],
        `--outfile=${join(work, 'plugin.mjs')}`,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    const artifact = Buffer.concat([readFileSync(join(work, 'plugin.mjs')), Buffer.from(suffix)]);
    writeFileSync(join(work, 'plugin.mjs'), artifact);
    const archive = execFileSync('tar', ['-czf', '-', '-C', work, 'manifest.json', 'plugin.mjs']);
    if (changes.id === undefined) {
      writeFileSync(join(project, 'plugin.mjs'), artifact);
      writeFileSync(join(project, 'manifest.json'), manifest);
    }
    const { id, version } = JSON.parse(manifest);
    return {
      ...{ id, version, manifest, artifact, archive },
      manifestSha256: sha256(manifest),
      artifactSha256: sha256(artifact),
      archiveSha256: sha256(archive),
    };
  } finally {
    rmSync(work, { recursive: true });
  }
}
