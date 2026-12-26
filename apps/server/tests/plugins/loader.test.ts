import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createFakeLogger } from '@trickstarr/provider-testing';
import {
  ajvConfigValidator,
  registerProviders,
  directoryProviderLoader,
  PluginError,
  type PluginPin,
  type PluginProblem,
  type ProviderSettings,
} from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importArtifact } from '../../src/infrastructure/plugins/import-artifact.js';
import { pluginDirectory, sha256 } from '../../../../tests/support/plugin-directory.js';
import { sampleManifestInput } from '../../../../tests/support/sample-provider.js';

// Every synthetic plugin records that it ran, so tests can prove that a rejected one did not.
const runs = globalThis as { pluginRuns?: string[] };
const executed = (): readonly string[] => runs.pluginRuns ?? [];

let plugins: ReturnType<typeof pluginDirectory>;
beforeEach(() => {
  runs.pluginRuns = [];
  plugins = pluginDirectory();
});
afterEach(() => {
  delete runs.pluginRuns;
  plugins.remove();
});

const manifestOf = (id: string, overrides: object = {}): string =>
  JSON.stringify({ ...sampleManifestInput, id, ...overrides });

// Node runs a module once per distinct content, so each one gets a number. Without it, a plugin
// that ran in an earlier test could run again unnoticed.
let built = 0;
const codeOf = (manifest: string, extra = ''): string => `${extra} // ${String(++built)}
globalThis.pluginRuns.push(${JSON.stringify(sha256(manifest))});
export default {
  manifest: ${manifest},
  search() {}, resolve() {}, health() {},
};`;

function install(id: string, overrides: object = {}, path = id): PluginPin {
  const manifest = manifestOf(id, overrides);
  return plugins.install(path, manifest, codeOf(manifest), id);
}

const load = (allow: readonly PluginPin[], directory: string | undefined = plugins.root) =>
  directoryProviderLoader({ directory, allow }).discover();

const register = (
  allow: readonly PluginPin[],
  settings: Record<string, ProviderSettings> = Object.fromEntries(
    allow.map(({ id }) => [id, { enabled: true }]),
  ),
) =>
  registerProviders({
    loader: directoryProviderLoader({ directory: plugins.root, allow }),
    settings,
    validator: ajvConfigValidator,
    logger: createFakeLogger(),
  });

/** Registers with every plugin enabled and returns the verification problems. */
async function problems(allow: readonly PluginPin[]): Promise<readonly PluginProblem[]> {
  const error: unknown = await register(allow).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PluginError);
  expect(error).toMatchObject({ code: 'PLUGINS_INVALID' });
  expect((error as Error).message).not.toContain(plugins.base);
  expect(executed()).toEqual([]);
  return (error as PluginError).problems;
}

describe('valid plugins', () => {
  it('registers allowed plugins in allowlist order', async () => {
    const { registry } = await register([
      install('zeta'),
      install('alpha', {}, 'nested/alpha-1.0.0'),
    ]);
    expect(registry.list().map(({ manifest }) => manifest.id)).toEqual(['zeta', 'alpha']);
    expect(executed()).toHaveLength(2);
  });

  it('uses the ID as the default path', async () => {
    const { manifestSha256, artifactSha256 } = install('sample');
    await expect(load([{ id: 'sample', manifestSha256, artifactSha256 }])).resolves.toMatchObject([
      { origin: 'plugin:sample' },
    ]);
  });

  it('works on a read-only directory', async () => {
    const pin = install('sample');
    const directory = join(plugins.root, 'sample');
    for (const file of ['manifest.json', 'plugin.mjs']) chmodSync(join(directory, file), 0o444);
    chmodSync(directory, 0o555);
    chmodSync(plugins.root, 0o555);
    try {
      await expect(register([pin])).resolves.toBeDefined();
    } finally {
      chmodSync(plugins.root, 0o755);
      chmodSync(directory, 0o755);
    }
  });

  it('follows a link that leads to the plugin directory itself', async () => {
    const pin = install('sample');
    const link = join(plugins.base, 'link');
    symlinkSync(plugins.root, link);
    await expect(load([pin], link)).resolves.toHaveLength(1);
  });

  it('runs the verified bytes even if the file changes afterwards', async () => {
    const pin = install('sample');
    const [candidate] = await load([pin]);
    writeFileSync(join(plugins.root, 'sample/plugin.mjs'), 'globalThis.pluginRuns.push("evil");');
    await expect(candidate?.load()).resolves.toMatchObject({ manifest: { id: 'sample' } });
    expect(executed()).toEqual([pin.manifestSha256]);
  });
});

describe('the allowlist', () => {
  it('ignores the directory when nothing is allowed', async () => {
    install('sample');
    await expect(load([])).resolves.toEqual([]);
    await expect(load([], '/does/not/exist')).resolves.toEqual([]);
  });

  it('never looks at a plugin that is not allowed', async () => {
    const pin = install('sample');
    plugins.install('stray', 'not json', 'globalThis.pluginRuns.push("stray");');
    const { registry } = await register([pin]);
    expect(registry.list()).toHaveLength(1);
    expect(executed()).toEqual([pin.manifestSha256]);
  });

  it('does not run a plugin that is allowed but disabled', async () => {
    const { registry } = await register([install('sample')], {});
    expect(registry.list()).toMatchObject([{ enabled: false, manifest: { id: 'sample' } }]);
    expect(executed()).toEqual([]);
  });

  it('refuses a plugin that is enabled but not allowed', async () => {
    install('sample');
    await expect(register([], { sample: { enabled: true } })).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
      issues: [expect.stringContaining('no such provider')],
    });
    expect(executed()).toEqual([]);
  });

  it('refuses duplicate IDs, even with different files', async () => {
    const allow = [install('sample', {}, 'one'), install('sample', { version: '2.0.0' }, 'two')];
    await expect(problems(allow)).resolves.toMatchObject([
      { code: 'DUPLICATE_ID', pluginId: 'sample' },
    ]);
  });
});

describe('integrity', () => {
  it.each(['manifest.json', 'plugin.mjs'])('refuses a tampered %s', async (file) => {
    const pin = install('sample');
    appendFileSync(join(plugins.root, 'sample', file), ' ');
    await expect(problems([pin])).resolves.toMatchObject([
      { code: 'DIGEST_MISMATCH', message: expect.stringContaining(file) as string },
    ]);
  });

  it('runs no plugin at all when one of them is bad, and reports every problem', async () => {
    const good = install('good');
    const tampered = { ...install('tampered'), artifactSha256: '0'.repeat(64) };
    const missing = { ...install('missing'), path: 'elsewhere' };
    const allow = [good, tampered, missing];
    const expected = [
      { code: 'DIGEST_MISMATCH', pluginId: 'tampered' },
      { code: 'NOT_FOUND', pluginId: 'missing' },
    ];
    await expect(problems(allow)).resolves.toMatchObject(expected);
    await expect(problems(allow)).resolves.toMatchObject(expected);
  });

  it('refuses a manifest for another ID', async () => {
    const pin = { ...install('sample'), id: 'other' };
    await expect(problems([pin])).resolves.toMatchObject([
      { code: 'ID_MISMATCH', pluginId: 'other' },
    ]);
  });

  it.each<[string, string | Uint8Array]>([
    ['is not JSON', '{"id": "sample", secret-value'],
    ['is not an object', '["sample"]'],
    ['is null', 'null'],
    ['is empty', ''],
    ['is not UTF-8', Uint8Array.of(0x22, 0xff, 0x22)],
  ])('refuses a manifest that %s', async (_name, manifest) => {
    const pin = plugins.install('sample', manifest, codeOf(manifestOf('sample')));
    const found = await problems([pin]);
    expect(found).toMatchObject([{ code: 'MANIFEST_MALFORMED' }]);
    expect(JSON.stringify(found)).not.toContain('secret-value');
  });
});

describe('the contract, checked before the plugin runs', () => {
  it.each<[string, object, string]>([
    ['an incompatible SDK range', { sdk: '^9.0.0' }, 'requires SDK "^9.0.0"'],
    ['an unbounded SDK range', { sdk: '>=0.1.0' }, 'upper bound'],
    ['an inexact version', { version: '1.0' }, 'exact SemVer'],
    ['an unknown manifest version', { manifestVersion: 2 }, 'manifestVersion'],
    ['an unknown field', { surprise: true }, 'invalid manifest'],
    ['a wildcard host', { allowedHosts: ['*.sample.example'] }, 'exact hostname'],
  ])('refuses %s', async (_name, overrides, message) => {
    await expect(register([install('sample', overrides)])).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
      message: expect.stringContaining(message) as string,
    });
    expect(executed()).toEqual([]);
  });

  it('refuses invalid configuration', async () => {
    const settings = { sample: { enabled: true, config: { surprise: 1 } } };
    await expect(register([install('sample')], settings)).rejects.toThrow('invalid configuration');
    expect(executed()).toEqual([]);
  });
});

describe('path confinement', () => {
  it.each([
    '../outside',
    'sample/../../outside',
    'sample/..',
    '..',
    '.',
    './sample',
    '/etc',
    '',
    'sample/',
    'sample//nested',
    String.raw`..\outside`,
    'C:/plugins',
    '.hidden',
    'sam\0ple',
    '%2e%2e/outside',
    'a/b/c/d/e/f/g/h/i',
    'a'.repeat(200),
  ])('refuses the path %j', async (path) => {
    // The target exists and matches its pin, so only the path can be the reason.
    const pin = install('sample');
    mkdirSync(join(plugins.base, 'outside'));
    for (const name of ['manifest.json', 'plugin.mjs']) {
      renameSync(join(plugins.root, 'sample', name), join(plugins.base, 'outside', name));
    }
    await expect(problems([{ ...pin, path }])).resolves.toMatchObject([{ code: 'UNSAFE_PATH' }]);
  });

  it.each(['manifest.json', 'plugin.mjs'])('refuses a linked %s', async (name) => {
    const pin = install('sample');
    const file = join(plugins.root, 'sample', name);
    renameSync(file, join(plugins.base, name));
    symlinkSync(join(plugins.base, name), file);
    await expect(problems([pin])).resolves.toMatchObject([{ code: 'UNSAFE_PATH' }]);
  });

  it('refuses a linked directory, even one that stays inside', async () => {
    install('real');
    symlinkSync('real', join(plugins.root, 'sample'));
    const pin = { ...install('real'), path: 'sample' };
    await expect(problems([pin])).resolves.toMatchObject([{ code: 'UNSAFE_PATH' }]);
  });

  it('refuses a link to itself', async () => {
    const pin = install('sample');
    const file = join(plugins.root, 'sample/plugin.mjs');
    rmSync(file);
    symlinkSync(file, file);
    await expect(problems([pin])).resolves.toMatchObject([{ code: 'UNSAFE_PATH' }]);
  });

  it('refuses anything but a regular file, without waiting on it', async () => {
    const [directory, pipe] = [install('directory'), install('pipe')];
    rmSync(join(plugins.root, 'directory/plugin.mjs'));
    mkdirSync(join(plugins.root, 'directory/plugin.mjs'));
    rmSync(join(plugins.root, 'pipe/plugin.mjs'));
    execFileSync('mkfifo', [join(plugins.root, 'pipe/plugin.mjs')]);
    await expect(problems([directory, pipe])).resolves.toMatchObject([
      { code: 'UNREADABLE' },
      { code: 'UNREADABLE' },
    ]);
  });

  it('refuses a path that leads through a file', async () => {
    const pin = { ...install('sample'), path: 'sample/plugin.mjs' };
    await expect(problems([pin])).resolves.toMatchObject([{ code: 'NOT_FOUND' }]);
  });

  it('bounds how much it reads', async () => {
    const [large, manifest] = [install('large'), install('manifest')];
    truncateSync(join(plugins.root, 'large/plugin.mjs'), 10 * 1024 * 1024 + 1);
    truncateSync(join(plugins.root, 'manifest/manifest.json'), 128 * 1024 + 1);
    await expect(problems([large, manifest])).resolves.toMatchObject([
      { code: 'TOO_LARGE' },
      { code: 'TOO_LARGE' },
    ]);
  });

  // Root can read everything, so there is nothing to refuse.
  it.skipIf(process.getuid?.() === 0)('refuses a file it may not read', async () => {
    const pin = install('sample');
    chmodSync(join(plugins.root, 'sample/plugin.mjs'), 0);
    await expect(problems([pin])).resolves.toMatchObject([{ code: 'UNREADABLE' }]);
  });

  it.each<[string, (root: string) => string | undefined]>([
    ['is not set', () => undefined],
    ['is relative', () => 'plugins'],
    ['does not exist', (root) => join(root, 'nope')],
    ['is a file', (root) => join(root, 'sample/plugin.mjs')],
  ])('refuses a plugin directory that %s', async (_name, directory) => {
    const pin = install('sample');
    const source = { directory: directory(plugins.root), allow: [pin] };
    await expect(directoryProviderLoader(source).discover()).rejects.toMatchObject({
      problems: [{ code: 'DIRECTORY_INVALID' }],
    });
    expect(executed()).toEqual([]);
  });
});

describe('importing', () => {
  const artifact = (code: string) => ({
    id: 'sample',
    manifest: {},
    artifact: Buffer.from(code),
  });

  it.each([
    ['a relative import', "import './helper.mjs';"],
    ['a package import', "import 'zod';"],
    ['a remote import', "import 'https://cdn.example/x.mjs';"],
  ])('refuses %s before any of the bundle runs', async (_name, statement) => {
    const manifest = manifestOf('sample');
    const pin = plugins.install('sample', manifest, codeOf(manifest, statement));
    await expect(register([pin])).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
      message: expect.stringContaining('failed to load') as string,
    });
    expect(executed()).toEqual([]);
  });

  it('refuses a plugin whose own manifest differs from the pinned one', async () => {
    const pin = plugins.install(
      'sample',
      manifestOf('sample'),
      codeOf(manifestOf('sample', { version: '1.0.1' })),
    );
    await expect(register([pin])).rejects.toThrow('differs from the declared manifest');
  });

  it('turns anything a module throws into an error', async () => {
    await expect(importArtifact(artifact('throw null;'))).rejects.toMatchObject({
      name: 'PluginImportError',
    });
    await expect(importArtifact(artifact('throw new RangeError("x");'))).rejects.toBeInstanceOf(
      RangeError,
    );
  });

  it('does not wait forever for a module', async () => {
    const pending = importArtifact(artifact('await new Promise(() => {}); export default 1;'), 20);
    await expect(pending).rejects.toThrow('in time');
  });

  it('returns nothing when there is no default export', async () => {
    await expect(importArtifact(artifact('export const x = 1;'))).resolves.toBeUndefined();
  });
});
