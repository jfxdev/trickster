import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderManifestInput } from '@trickster/sdk';
import type { InstallRequest, PluginPackage, PluginProvenance } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  dataDirectory,
  executed,
  forgetRuns,
  installRequest,
  pluginPackage,
  reasonOf,
} from '../support/plugin-store.js';

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(() => {
  // Nothing in this file may ever run a plugin.
  expect(executed()).toEqual([]);
  data.remove();
});

const v = (version: string) => installRequest({ version });
const artifactOf = (id: string, version: string): string => {
  const directory = join(data.root, 'plugins/artifacts', id, version);
  const [stored = ''] = readdirSync(directory);
  return join(directory, stored, 'plugin.mjs');
};

describe('inspecting', () => {
  it('describes a package without storing it', async () => {
    const { manager } = await data.open();
    const { manifest, artifact, digests } = pluginPackage();
    expect(manager.inspect({ manifest, artifact })).toMatchObject({
      ...digests,
      manifest: { id: 'sample', version: '1.0.0', allowedHosts: ['files.sample.example'] },
      manifestBytes: manifest.length,
      artifactBytes: artifact.length,
    });
    expect(data.files()).toEqual([]);
  });

  const text = (value: string) => ({ manifest: Buffer.from(value) });
  it.each<[string, Partial<ProviderManifestInput> | Partial<PluginPackage>, string]>([
    ['a manifest that is not JSON', text('{"secret-value'), 'MANIFEST_INVALID'],
    ['a manifest that is not UTF-8', { manifest: Uint8Array.of(0xff) }, 'MANIFEST_INVALID'],
    ['a manifest that is no object', text('"secret-value"'), 'MANIFEST_INVALID'],
    [
      'a manifest with an unknown field',
      { surprise: 'secret-value' } as object,
      'MANIFEST_INVALID',
    ],
    ['an ID that is a path', { id: '../secret-value' }, 'MANIFEST_INVALID'],
    ['a version that is a path', { version: '../secret-value' }, 'MANIFEST_INVALID'],
    ['an endless version', { version: `1.0.0-${'x'.repeat(200)}` }, 'MANIFEST_INVALID'],
    ['an endless SDK range', { sdk: `^0.2.0 ${'|| ^0.2.0 '.repeat(40)}` }, 'MANIFEST_INVALID'],
    ['another SDK', { sdk: '^9.0.0' }, 'SDK_INCOMPATIBLE'],
    ['an oversized manifest', { manifest: Buffer.alloc(128 * 1024 + 1) }, 'TOO_LARGE'],
    ['an oversized artifact', { artifact: Buffer.alloc(10 * 1024 * 1024 + 1) }, 'TOO_LARGE'],
    ['an empty artifact', { artifact: Buffer.alloc(0) }, 'ARTIFACT_INVALID'],
  ])('refuses %s, and so does installing', async (_name, change, reason) => {
    const { manager } = await data.open();
    const isFile = 'manifest' in change || 'artifact' in change;
    const request = installRequest(isFile ? {} : (change as Partial<ProviderManifestInput>));
    const files = isFile ? { ...request.files, ...change } : request.files;
    expect(() => manager.inspect(files)).toThrow(expect.objectContaining({ reason }) as Error);
    expect(() => manager.inspect(files)).not.toThrow('secret-value');
    await expect(reasonOf(manager.install({ ...request, files }))).resolves.toBe(reason);
    expect(data.files()).toEqual([]);
  });
});

describe('installing', () => {
  it('stores a new plugin, disabled, with where it came from', async () => {
    const { manager, logger } = await data.open();
    const source: PluginProvenance = {
      type: 'github',
      repository: 'owner/name',
      tag: 'v1.0.0',
      asset: 'plugin.tgz',
      assetSha256: 'c'.repeat(64),
    };
    const { digests } = pluginPackage();
    const status = await manager.install({ ...installRequest(), source });
    expect(status).toEqual({
      plugins: [
        {
          id: 'sample',
          enabled: false,
          desiredVersion: '1.0.0',
          previousVersion: null,
          versions: [
            {
              generation: 1,
              version: '1.0.0',
              sdk: '^0.2.0',
              ...digests,
              manifestBytes: expect.any(Number) as number,
              artifactBytes: expect.any(Number) as number,
              source,
              installedAt: new Date(data.clock.now()).toISOString(),
              compatible: true,
            },
          ],
          active: undefined,
          pendingActivation: undefined,
        },
      ],
      removed: [],
      restartRequired: undefined,
    });
    await expect(manager.status()).resolves.toEqual(status);
    expect(logger.entries).toMatchObject([
      { level: 'info', message: 'plugin installed', fields: { pluginId: 'sample' } },
    ]);
  });

  it.each<[string, unknown]>([
    ['is missing', undefined],
    ['is not a confirmation', { trusted: 'yes' }],
    ['is refused', { trusted: false }],
  ])('needs an approval; one that %s will not do', async (_name, approval) => {
    const { manager } = await data.open();
    const request = { ...installRequest(), approval } as InstallRequest;
    await expect(reasonOf(manager.install(request))).resolves.toBe('NOT_APPROVED');
    expect(data.files()).toEqual([]);
  });

  it.each(['manifestSha256', 'artifactSha256'])(
    'refuses files other than the approved ones: %s',
    async (name) => {
      const { manager } = await data.open();
      const { digests } = pluginPackage();
      const approve = (expected: typeof digests) =>
        manager.install({ ...installRequest(), approval: { trusted: true, expected } });
      await expect(reasonOf(approve({ ...digests, [name]: '0'.repeat(64) }))).resolves.toBe(
        'DIGEST_MISMATCH',
      );
      expect(data.files()).toEqual([]);
      await expect(approve(digests)).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    },
  );

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['an unknown type', { type: 'url', url: 'https://user:secret-value@host.example' }],
    ['an inherited name', { type: 'constructor' }],
    ['a surplus field', { type: 'local', path: '/secret-value' }],
    [
      'an accessor, which would not be written',
      new (class {
        get type() {
          return 'local';
        }
      })(),
    ],
    ['a missing field', { type: 'github', repository: 'owner/name', tag: 'v1' }],
    [
      'a URL instead of a host',
      {
        type: 'npm',
        registry: 'https://user:secret-value@registry.example',
        package: 'plugin',
        version: '1.0.0',
        integrity: `sha512-${'A'.repeat(86)}==`,
      },
    ],
  ])('refuses a source described by %s', async (_name, source) => {
    const { manager } = await data.open();
    const pending = manager.install({ ...installRequest(), source: source as PluginProvenance });
    await expect(pending).rejects.toMatchObject({ reason: 'SOURCE_INVALID' });
    await expect(pending).rejects.not.toThrow('secret-value');
    expect(data.files()).toEqual([]);
  });

  it('adds a version next to the desired one, and never replaces a version', async () => {
    const { manager } = await data.open();
    await manager.install(v('1.0.0'));
    await expect(manager.install(v('1.1.0'))).resolves.toMatchObject({
      plugins: [
        { desiredVersion: '1.0.0', versions: [{ version: '1.0.0' }, { version: '1.1.0' }] },
      ],
    });
    const before = data.files();
    const other = installRequest({ version: '1.0.0' }, 'other content');
    await expect(reasonOf(manager.install(other))).resolves.toBe('VERSION_CONFLICT');
    expect(data.files()).toEqual(before);
  });

  it('does nothing when repeated, except for repairing damaged files', async () => {
    const { manager, logger, store } = await data.open();
    const first = await manager.install(v('1.0.0'));
    data.clock.advance(60_000);
    await expect(manager.install(v('1.0.0'))).resolves.toEqual(first);
    expect(logger.entries).toHaveLength(1);

    const file = artifactOf('sample', '1.0.0');
    rmSync(file);
    writeFileSync(file, 'something else');
    const [installed] = first.plugins[0]?.versions ?? [];
    if (installed === undefined) throw new Error('not installed');
    await expect(reasonOf(store.verify('sample', installed))).resolves.toBe('ARTIFACT_INVALID');
    // The repaired files get a place of their own, and only that changes.
    const repaired = await manager.install(v('1.0.0'));
    const [version] = repaired.plugins[0]?.versions ?? [];
    if (version === undefined) throw new Error('not installed');
    expect(version.generation).toBeGreaterThan(installed.generation);
    expect(version).toEqual({ ...installed, generation: version.generation });
    await expect(store.verify('sample', version)).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it('enforces the quotas and never removes a version to make room', async () => {
    const size = (request: InstallRequest) =>
      request.files.manifest.byteLength + request.files.artifact.byteLength;
    const limits = {
      maxPlugins: 2,
      maxVersionsPerPlugin: 2,
      maxTotalBytes: size(v('1.0.0')) * 4 + 100,
    };
    const { manager } = await data.open({ limits });
    await manager.install(v('1.0.0'));
    await manager.install(v('1.1.0'));
    const rejected = (request: InstallRequest) => reasonOf(manager.install(request));
    await expect(rejected(v('1.2.0'))).resolves.toBe('QUOTA_EXCEEDED');
    await manager.install(installRequest({ id: 'other1' }));
    await expect(rejected(installRequest({ id: 'other2' }))).resolves.toBe('QUOTA_EXCEEDED');
    const large = installRequest({ id: 'other1', version: '2.0.0' }, 'x'.repeat(5000));
    await expect(rejected(large)).resolves.toBe('QUOTA_EXCEEDED');
    expect((await manager.status()).plugins.map(({ versions }) => versions.length)).toEqual([1, 2]);

    // Lower limits do not take anything away.
    const { manager: strict } = await data.open({ limits: { maxTotalBytes: 1, maxPlugins: 1 } });
    await expect(strict.enable('sample')).resolves.toMatchObject({ plugins: [{}, {}] });
  });
});

describe('the desired state', () => {
  it('is changed step by step', async () => {
    const { manager, logger } = await data.open();
    await manager.install(v('1.0.0'));
    await manager.install(v('1.1.0'));
    await expect(manager.enable('sample')).resolves.toMatchObject({ plugins: [{ enabled: true }] });
    await expect(manager.selectVersion('sample', '1.1.0')).resolves.toMatchObject({
      plugins: [{ enabled: true, desiredVersion: '1.1.0', previousVersion: '1.0.0' }],
    });
    await expect(manager.selectVersion('sample', '1.0.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.0.0', previousVersion: '1.1.0' }],
    });
    await expect(manager.disable('sample')).resolves.toMatchObject({
      plugins: [{ enabled: false }],
    });
    expect(logger.entries.map(({ message }) => message)).toEqual([
      'plugin installed',
      'plugin installed',
      'plugin enabled',
      'plugin version selected',
      'plugin version selected',
      'plugin disabled',
    ]);
  });

  it('is not written again if nothing changes', async () => {
    const { manager, logger } = await data.open();
    await manager.install(v('1.0.0'));
    await manager.enable('sample');
    const { length } = logger.entries;
    await manager.enable('sample');
    await manager.selectVersion('sample', '1.0.0');
    await manager.disable('sample');
    await manager.disable('sample');
    expect(logger.entries).toHaveLength(length + 1);
  });

  it('refuses what is not installed, without repeating it', async () => {
    const { manager } = await data.open();
    await manager.install(v('1.0.0'));
    for (const id of ['other', '../secret-value', '__proto__']) {
      await expect(reasonOf(manager.enable(id))).resolves.toBe('UNKNOWN_PLUGIN');
      await expect(reasonOf(manager.disable(id))).resolves.toBe('UNKNOWN_PLUGIN');
      await expect(reasonOf(manager.remove(id))).resolves.toBe('UNKNOWN_PLUGIN');
      await expect(manager.enable(id)).rejects.not.toThrow('secret-value');
    }
    for (const version of ['2.0.0', '../secret-value']) {
      await expect(reasonOf(manager.selectVersion('sample', version))).resolves.toBe(
        'UNKNOWN_VERSION',
      );
      await expect(reasonOf(manager.removeVersion('sample', version))).resolves.toBe(
        'UNKNOWN_VERSION',
      );
    }
  });

  it('never points to files that are damaged', async () => {
    const { manager } = await data.open();
    await manager.install(v('1.0.0'));
    await manager.install(v('1.1.0'));
    const file = artifactOf('sample', '1.1.0');
    rmSync(file);
    const before = data.state();
    await expect(reasonOf(manager.selectVersion('sample', '1.1.0'))).resolves.toBe(
      'ARTIFACT_INVALID',
    );
    expect(data.state()).toEqual(before);
    await expect(manager.enable('sample')).resolves.toMatchObject({ plugins: [{ enabled: true }] });
  });

  it('never points to a version that this server cannot run, but lets go of one', async () => {
    const { manager } = await data.open();
    await manager.install(v('1.0.0'));
    await manager.install(installRequest({ version: '2.0.0', sdk: '>=0.2.0 <0.4.0' }));
    await manager.enable('sample');

    const { manager: upgraded } = await data.open({ sdkVersion: '0.3.0' });
    await expect(upgraded.status()).resolves.toMatchObject({
      plugins: [{ versions: [{ compatible: false }, { compatible: true }] }],
    });
    await upgraded.disable('sample');
    await expect(reasonOf(upgraded.enable('sample'))).resolves.toBe('SDK_INCOMPATIBLE');
    await upgraded.selectVersion('sample', '2.0.0');
    await expect(reasonOf(upgraded.selectVersion('sample', '1.0.0'))).resolves.toBe(
      'SDK_INCOMPATIBLE',
    );
    await expect(upgraded.enable('sample')).resolves.toMatchObject({
      plugins: [{ enabled: true, desiredVersion: '2.0.0' }],
    });
  });
});

describe('the version to go back to', () => {
  it('is not one that only has the name of the running one', async () => {
    const { digests } = pluginPackage({ version: '1.0.0' });
    const { manager } = await data.open({
      active: [{ id: 'sample', version: '1.0.0', ...digests }],
    });
    // 1.0.0 is running, but what is installed under that name now has never run.
    await manager.install(v('1.1.0'));
    await manager.install(installRequest({ version: '1.0.0' }, 'other content'));
    await manager.install(v('1.2.0'));
    await expect(manager.selectVersion('sample', '1.2.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.2.0', previousVersion: '1.1.0' }],
    });
    await expect(manager.removeVersion('sample', '1.0.0')).resolves.toBeDefined();
  });
});

describe('removing', () => {
  it('keeps the versions that are in use', async () => {
    const { digests } = pluginPackage({ version: '1.2.0' });
    const { manager } = await data.open({
      active: [{ id: 'sample', version: '1.2.0', ...digests }],
    });
    for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) await manager.install(v(version));
    // Running: 1.2.0. That is also the one to go back to.
    await manager.selectVersion('sample', '1.1.0');
    for (const version of ['1.1.0', '1.2.0']) {
      await expect(reasonOf(manager.removeVersion('sample', version))).resolves.toBe(
        'VERSION_IN_USE',
      );
    }
    await manager.removeVersion('sample', '1.0.0');
    const { plugins } = await manager.removeVersion('sample', '1.3.0');
    expect(plugins[0]?.versions.map(({ version }) => version)).toEqual(['1.1.0', '1.2.0']);
    expect(data.files().filter((path) => path.endsWith('.mjs'))).toHaveLength(2);
  });

  it('keeps every version if it is not known what is running', async () => {
    const { manager: server } = await data.open({ active: [] });
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) await server.install(v(version));

    // A server that runs 1.0.0 would lose it: the store does not say that it is in use.
    const { manager: tool } = await data.open();
    await tool.selectVersion('sample', '1.1.0');
    await tool.selectVersion('sample', '1.2.0');
    await expect(tool.status()).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.2.0', previousVersion: '1.1.0' }],
    });
    const before = data.files();
    await expect(reasonOf(tool.removeVersion('sample', '1.0.0'))).resolves.toBe('VERSION_IN_USE');
    expect(data.files()).toEqual(before);

    // Nothing is running, and the process knows it.
    await server.removeVersion('sample', '1.0.0');
    expect(data.files()).not.toEqual(before);
  });

  it('takes the files along', async () => {
    const { manager } = await data.open();
    await manager.install(v('1.0.0'));
    await manager.install(installRequest({ id: 'other' }));
    await expect(manager.remove('sample')).resolves.toMatchObject({ plugins: [{ id: 'other' }] });
    await manager.remove('other');
    expect(data.files()).toEqual(['plugins.lock.json', 'plugins/recovery/plugins.lock.json']);
  });
});

describe('desired and active state', () => {
  const active = [{ id: 'sample', version: '1.0.0', ...pluginPackage().digests }];

  it('differ until the next start', async () => {
    const { manager: setup } = await data.open({ active: [] });
    await expect(setup.install(v('1.0.0'))).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ active: null, pendingActivation: false }],
    });
    await expect(setup.enable('sample')).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ active: null, pendingActivation: true }],
    });

    const { manager } = await data.open({ active });
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ active: { version: '1.0.0' }, pendingActivation: false }],
    });
    await expect(manager.disable('sample')).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ enabled: false, active: { version: '1.0.0' }, pendingActivation: true }],
    });
    // Changing it back needs no restart.
    await expect(manager.enable('sample')).resolves.toMatchObject({ restartRequired: false });
    await manager.install(v('1.1.0'));
    await expect(manager.selectVersion('sample', '1.1.0')).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ desiredVersion: '1.1.0', active: { version: '1.0.0' } }],
    });
  });

  it('remember the running version as the one to go back to', async () => {
    const { manager } = await data.open({ active });
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) await manager.install(v(version));
    await manager.selectVersion('sample', '1.1.0');
    // 1.1.0 has never run, so it is not known to work.
    await expect(manager.selectVersion('sample', '1.2.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.2.0', previousVersion: '1.0.0' }],
    });
    await expect(manager.selectVersion('sample', '1.0.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.0.0', previousVersion: null }],
    });
  });

  it('show a removed plugin while it runs, and notice other content under the same version', async () => {
    const { manager } = await data.open({ active });
    await manager.install(v('1.0.0'));
    await manager.enable('sample');
    await expect(manager.remove('sample')).resolves.toEqual({
      plugins: [],
      removed: active,
      restartRequired: true,
    });
    await manager.install(installRequest({}, 'other content'));
    await expect(manager.enable('sample')).resolves.toMatchObject({
      removed: [],
      restartRequired: true,
      plugins: [{ desiredVersion: '1.0.0', active: active[0], pendingActivation: true }],
    });
  });
});
