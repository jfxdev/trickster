import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { openFilesystemPluginStore } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCKFILE_SCHEMA_VERSION } from '../../src/infrastructure/plugin-store/lockfile.js';
import { dataDirectory, installRequest, pluginPackage, reasonOf } from '../support/plugin-store.js';

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
});
afterEach(() => {
  data.remove();
});

const at = (...path: string[]) => join(data.root, ...path);
const { digests } = pluginPackage();
const VERSION = `plugins/artifacts/sample/1.0.0/1-${digests.artifactSha256}`;
const install = async () => {
  const opened = await data.open();
  await opened.manager.install(installRequest());
  return opened;
};

describe('the data directory', () => {
  it.each<[string, () => string]>([
    ['relative', () => 'data'],
    ['missing', () => at('nope')],
    [
      'a file',
      () => {
        writeFileSync(at('file'), '');
        return at('file');
      },
    ],
  ])('must not be %s', async (_name, directory) => {
    const pending = openFilesystemPluginStore({
      directory: directory(),
      logger: createFakeLogger(),
    });
    await expect(pending).rejects.toMatchObject({ reason: 'STORE_UNAVAILABLE' });
    await expect(pending).rejects.not.toThrow(data.base);
  });

  it('is not touched by reading', async () => {
    const { manager } = await data.open();
    await expect(manager.status()).resolves.toMatchObject({ plugins: [] });
    expect(readdirSync(data.root)).toEqual([]);
  });

  it('is readable for the owner only', async () => {
    await install();
    const mode = (path: string) => (statSync(at(path)).mode & 0o777).toString(8);
    for (const path of ['plugins', 'plugins/artifacts', 'plugins/recovery', VERSION]) {
      expect(mode(path), path).toBe('700');
    }
    expect(mode('plugins.lock.json')).toBe('600');
    for (const name of ['manifest.json', 'plugin.mjs'])
      expect(mode(`${VERSION}/${name}`)).toBe('400');
  });

  it('holds no secrets and no paths in the lockfile', async () => {
    await install();
    expect(readFileSync(data.lockfile, 'utf8')).not.toContain(data.base);
  });

  // Root may write everywhere.
  it.skipIf(process.getuid?.() === 0)('may be read-only as long as nothing changes', async () => {
    const { manager } = await install();
    chmodSync(at('plugins/recovery'), 0o500);
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    const pending = manager.enable('sample');
    await expect(pending).rejects.toMatchObject({ reason: 'STORE_UNAVAILABLE' });
    await expect(pending).rejects.toThrow('EACCES');
    await expect(pending).rejects.not.toThrow(data.base);
    chmodSync(at('plugins/recovery'), 0o700);
    await expect(manager.enable('sample')).resolves.toMatchObject({ plugins: [{ enabled: true }] });
  });
});

describe('links', () => {
  it.each(['plugins', 'plugins/artifacts', 'plugins/staging', 'plugins/recovery'])(
    'are not followed in place of %s',
    async (path) => {
      const { manager } = await install();
      const outside = join(data.base, 'outside');
      renameSync(at(path), outside);
      symlinkSync(outside, at(path));
      const before = readdirSync(outside, { recursive: true });
      await expect(reasonOf(manager.install(installRequest({ version: '1.1.0' })))).resolves.toBe(
        'STORE_UNAVAILABLE',
      );
      expect(readdirSync(outside, { recursive: true })).toEqual(before);
    },
  );

  it('are refused in place of the lockfile', async () => {
    const { manager } = await install();
    renameSync(data.lockfile, join(data.base, 'elsewhere'));
    symlinkSync(join(data.base, 'elsewhere'), data.lockfile);
    await expect(reasonOf(manager.status())).resolves.toBe('LOCKFILE_INVALID');
    await expect(reasonOf(manager.remove('sample'))).resolves.toBe('LOCKFILE_INVALID');
  });

  it.each(['plugins/artifacts/sample', 'plugins/artifacts/sample/1.0.0', VERSION])(
    'are refused in place of %s',
    async (path) => {
      const { manager } = await install();
      const outside = join(data.base, 'outside');
      renameSync(at(path), outside);
      symlinkSync(outside, at(path));
      await expect(reasonOf(manager.enable('sample'))).resolves.toBe('ARTIFACT_INVALID');
      expect(existsSync(outside)).toBe(true);
    },
  );

  it('are removed, and what they lead to is kept, when they are left over', async () => {
    const { store } = await install();
    const outside = join(data.base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious'), 'x');
    for (const path of ['artifacts/other', 'artifacts/sample/2.0.0', 'staging/link']) {
      symlinkSync(outside, at('plugins', path));
    }
    await store.recover();
    expect(existsSync(join(outside, 'precious'))).toBe(true);
    expect(readdirSync(at('plugins/staging'))).toEqual([]);
    expect(readdirSync(at('plugins/artifacts'))).toEqual(['sample']);
    expect(readdirSync(at('plugins/artifacts/sample'))).toEqual(['1.0.0']);
  });
});

describe('an unusable lockfile', () => {
  it.each<[string, () => void, string]>([
    [
      'is corrupt',
      () => {
        appendFileSync(data.lockfile, '}');
      },
      'LOCKFILE_INVALID',
    ],
    [
      'is empty',
      () => {
        writeFileSync(data.lockfile, '');
      },
      'LOCKFILE_INVALID',
    ],
    [
      'is too large',
      () => {
        writeFileSync(data.lockfile, ' '.repeat(4 * 1024 * 1024 + 1));
      },
      'LOCKFILE_INVALID',
    ],
    [
      'is newer',
      () => {
        writeFileSync(
          data.lockfile,
          JSON.stringify({ schemaVersion: LOCKFILE_SCHEMA_VERSION + 1 }),
        );
      },
      'LOCKFILE_UNSUPPORTED',
    ],
    [
      'is missing',
      () => {
        rmSync(data.lockfile);
      },
      'LOCKFILE_MISSING',
    ],
    [
      'is missing, with only its copy left',
      () => {
        rmSync(data.lockfile);
        rmSync(at('plugins/artifacts'), { recursive: true });
      },
      'LOCKFILE_MISSING',
    ],
  ])('that %s stops everything and is left alone', async (_name, damage, reason) => {
    const { manager, store } = await install();
    damage();
    const files = data.files();
    const content = existsSync(data.lockfile) ? readFileSync(data.lockfile) : undefined;
    for (const attempt of [
      () => manager.status(),
      () => manager.install(installRequest({ version: '1.1.0' })),
      () => manager.remove('sample'),
      () => store.recover(),
    ]) {
      await expect(reasonOf(attempt())).resolves.toBe(reason);
    }
    expect(data.files()).toEqual(files);
    expect(existsSync(data.lockfile) ? readFileSync(data.lockfile) : undefined).toEqual(content);
  });

  it('can be replaced by the copy, which holds the state before the last change', async () => {
    const { manager } = await install();
    const before = await manager.status();
    await manager.enable('sample');
    writeFileSync(data.lockfile, 'broken');
    cpSync(at('plugins/recovery/plugins.lock.json'), data.lockfile);
    await expect(manager.status()).resolves.toEqual(before);
  });
});

describe('the copy of the lockfile after a repair', () => {
  it('leads to the repaired files, not to the damaged ones', async () => {
    const { manager } = await install();
    await manager.enable('sample');
    rmSync(at(VERSION, 'plugin.mjs'));
    await manager.install(installRequest());
    writeFileSync(data.lockfile, 'broken');
    cpSync(at('plugins/recovery/plugins.lock.json'), data.lockfile);

    // What a start does.
    const { store } = await data.open();
    await store.recover();
    const { plugins } = await store.read();
    expect(plugins).toMatchObject([{ id: 'sample', enabled: true }]);
    for (const version of plugins[0]?.versions ?? []) await store.verify('sample', version);
  });
});

describe('leftovers', () => {
  it('are removed by the next change, whatever they are', async () => {
    const { manager } = await install();
    const expected = data.files();
    mkdirSync(at('plugins/staging/one'));
    writeFileSync(at('plugins/staging/one/plugin.mjs'), 'half');
    writeFileSync(at('plugins/staging/two'), 'x');
    cpSync(at('plugins/artifacts/sample'), at('plugins/artifacts/other'), { recursive: true });
    cpSync(at(VERSION), at('plugins/artifacts/sample/1.0.0/older'), { recursive: true });
    writeFileSync(at('plugins/artifacts/sample/file'), 'x');
    mkdirSync(at('.plugins.lock.json.1.tmp'));
    writeFileSync(at('plugins/recovery/.plugins.lock.json.1.tmp'), 'half');
    await manager.enable('sample');
    expect(data.files()).toEqual(expected);
  });
});

describe('the files of running plugins', () => {
  /** A server that runs what is enabled. */
  const running = async () => {
    const first = await install();
    await first.manager.enable('sample');
    const active = [{ id: 'sample', version: '1.0.0', ...digests }];
    const server = await data.open({ active });
    const { allow } = server.store.activate(await server.store.read());
    expect(allow).toMatchObject([{ id: 'sample', path: VERSION }]);
    return server;
  };
  const isStored = () => existsSync(at(VERSION, 'plugin.mjs'));

  it('stay until the next start when the plugin is removed', async () => {
    const { manager, store } = await running();
    await expect(manager.remove('sample')).resolves.toMatchObject({ plugins: [] });
    // Neither a later change nor a cleanup takes them.
    await manager.install(installRequest({ id: 'other' }));
    await store.recover();
    expect(isStored()).toBe(true);
    // The same version again gets a place of its own.
    const { plugins } = await manager.install(installRequest());
    expect(plugins.find(({ id }) => id === 'sample')?.versions[0]?.generation).toBeGreaterThan(1);
    expect(isStored()).toBe(true);

    const next = await data.open();
    await next.store.recover();
    expect(isStored()).toBe(false);
    for (const plugin of (await next.store.read()).plugins) {
      for (const version of plugin.versions) await next.store.verify(plugin.id, version);
    }
  });

  it('stay while a repair replaces them', async () => {
    const { manager } = await running();
    rmSync(at(VERSION, 'manifest.json'));
    await manager.install(installRequest());
    expect(isStored()).toBe(true);
    expect(readdirSync(at('plugins/artifacts/sample/1.0.0'))).toHaveLength(2);
  });

  it('cannot be removed as a version, even if another one is desired', async () => {
    const { manager } = await running();
    for (const version of ['1.1.0', '1.2.0']) {
      await manager.install(installRequest({ version }));
      await manager.selectVersion('sample', version);
    }
    const before = data.files();
    await expect(reasonOf(manager.removeVersion('sample', '1.0.0'))).resolves.toBe(
      'VERSION_IN_USE',
    );
    expect(data.files()).toEqual(before);
  });
});

describe('numbers of changes', () => {
  it('go on after a restart, so that no path is used twice', async () => {
    await install();
    for (const version of ['1.1.0', '1.2.0']) {
      await (await data.open()).manager.install(installRequest({ version }));
    }
    const { plugins } = await (await data.open()).manager.status();
    expect(plugins[0]?.versions.map(({ generation }) => generation)).toEqual([1, 2, 3]);
  });

  it('do not need what earlier versions used as a lock, which is removed', async () => {
    const { manager } = await install();
    mkdirSync(at('plugins/lock'));
    writeFileSync(at('plugins/lock/41'), '');
    await manager.enable('sample');
    expect(existsSync(at('plugins/lock'))).toBe(false);
  });
});

describe('concurrent changes', () => {
  it('of one process are made one after the other', async () => {
    const { manager } = await data.open();
    const ids = Array.from({ length: 8 }, (_, index) => `p${String(index)}`);
    await Promise.all(ids.map((id) => manager.install(installRequest({ id }))));
    expect((await manager.status()).plugins.map(({ id }) => id)).toEqual(ids);
  });

  it('of one process are limited in number', async () => {
    const { manager } = await install();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => manager.enable('sample')),
    );
    const refused = results.filter(({ status }) => status === 'rejected');
    expect(refused).toHaveLength(4);
    expect(refused[0]).toMatchObject({ reason: { reason: 'STORE_BUSY' } });
    await expect(manager.enable('sample')).resolves.toBeDefined();
  });

  it('are refused once the store is closed, which waits for the last one', async () => {
    const { manager } = await data.open();
    const pending = manager.install(installRequest());
    await manager.close();
    expect(existsSync(data.lockfile)).toBe(true);
    await expect(pending).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    await expect(reasonOf(manager.enable('sample'))).resolves.toBe('STORE_BUSY');
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    // Twice does no harm, not even to the next owner.
    const next = await data.open();
    await manager.close();
    await expect(next.manager.enable('sample')).resolves.toBeDefined();
  });

  it('stop when the data directory has been replaced, and write nothing', async () => {
    const { manager, store } = await install();
    const moved = join(data.base, 'moved');
    const pending = store.update((state) => {
      renameSync(data.root, moved);
      cpSync(moved, data.root, { recursive: true });
      return { state: { plugins: state.plugins.map((plugin) => ({ ...plugin, enabled: true })) } };
    });
    await expect(reasonOf(pending)).resolves.toBe('LOCK_LOST');
    const files = data.files();
    await expect(reasonOf(manager.remove('sample'))).resolves.toBe('LOCK_LOST');
    expect(data.files()).toEqual(files);
    expect(data.state()).toMatchObject({ plugins: [{ id: 'sample', enabled: false }] });
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ enabled: false }] });
  });

  it('report a defect as what it is', async () => {
    const { store } = await install();
    const defect = () => {
      throw new TypeError('defect');
    };
    await expect(store.update(defect)).rejects.toBeInstanceOf(TypeError);
    await expect(store.recover()).resolves.toBeUndefined();
  });
});
