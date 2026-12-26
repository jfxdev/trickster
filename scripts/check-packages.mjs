// Packs the public packages and checks what a consumer would receive. Run `pnpm build` first.
// `test:pack` then uses them from outside the workspace. Usage: check-packages.mjs [output directory]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const REPOSITORY_URL = 'git+https://github.com/jfxdev/trickstarr.git';
const SHIPPED = /^(LICENSE|README\.md|package\.json|dist\/[\w./-]+\.(js|d\.ts)(\.map)?)$/;

const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8' });
const json = (text) => JSON.parse(text);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const work = mkdtempSync(join(tmpdir(), 'trickstarr-packages-'));
const output = process.argv[2] === undefined ? join(work, 'packages') : resolve(process.argv[2]);
mkdirSync(output, { recursive: true });

function pack(directory, destination) {
  const result = json(
    run('pnpm', ['pack', '--json', '--pack-destination', destination], directory),
  );
  return resolve(directory, result.filename);
}

/** Says so if npm has this version with other content: then the change reaches nobody without a new version. */
async function compareWithPublished(name, version, tarball) {
  const response = await fetch(
    `https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`,
    {
      signal: AbortSignal.timeout(30_000),
    },
  ).catch(() => undefined);
  if (!response?.ok) return;
  const { dist } = await response.json();
  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
  if (dist.integrity === integrity) return;
  console.log(
    `::warning::${name}@${version} is published with other content. It stays as it is until the version changes.`,
  );
}

async function check(folder) {
  const directory = join(repository, 'packages', folder);
  const tarball = pack(directory, output);
  assert.equal(sha256(pack(directory, join(work, 'again'))), sha256(tarball), 'not reproducible');

  const files = run('tar', ['-tzf', tarball])
    .trim()
    .split('\n')
    .map((file) => file.replace(/^package\//, ''));
  for (const file of files) assert.match(file, SHIPPED, `${folder} ships ${file}`);
  for (const file of ['LICENSE', 'README.md']) assert.ok(files.includes(file), `no ${file}`);
  for (const file of files.filter((name) => name.endsWith('.js'))) {
    assert.ok(files.includes(file.replace(/\.js$/, '.d.ts')), `${file} has no declarations`);
  }

  const manifest = json(run('tar', ['-xzOf', tarball, 'package/package.json']));
  const { name, version, publishConfig, repository: origin } = manifest;
  assert.match(
    version,
    /^\d+\.\d+\.\d+(-[\w.-]+)?$/,
    'npm needs SemVer, not the version of the application',
  );
  assert.equal(manifest.license, 'MIT');
  assert.equal(origin.url, REPOSITORY_URL, 'npm provenance needs the repository');
  assert.equal(origin.directory, `packages/${folder}`);
  assert.deepEqual(publishConfig, { access: 'public', provenance: true });
  assert.deepEqual(Object.keys(manifest.exports), ['.'], 'only one entry point is public');
  for (const target of Object.values(manifest.exports['.'])) {
    assert.ok(files.includes(target.replace(/^\.\//, '')), `${target} is exported but not shipped`);
  }
  for (const [dependency, range] of Object.entries(manifest.dependencies)) {
    assert.match(
      range,
      /^\d+\.\d+\.\d+$/,
      `${dependency} must have an exact version, not ${range}`,
    );
  }
  await compareWithPublished(name, version, tarball);
  console.log(`${name}@${version}: ${files.length} files, sha256 ${sha256(tarball)}`);
  return { manifest, tarball };
}

try {
  const packages = [await check('sdk'), await check('provider-testing')];
  const [sdk, toolkit] = packages.map((entry) => entry.manifest);
  assert.equal(toolkit.dependencies[sdk.name], sdk.version, 'the toolkit needs this SDK version');
  writeFileSync(
    join(output, 'SHA256SUMS'),
    packages
      .map(({ tarball }) => `${sha256(tarball)}  ${tarball.slice(output.length + 1)}\n`)
      .join(''),
  );
  console.log('Packages: ok');
} finally {
  rmSync(work, { recursive: true, force: true });
}
