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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createFakeClock, createFakeLogger } from '@trickster/provider-testing';
import { openFilesystemPluginStore } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease, LEASE_MS } from '../../src/infrastructure/plugin-store/lease.js';
import { dataDirectory, installRequest, pluginPackage, reasonOf } from '../support/plugin-store.js';

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
});
afterEach(() => {
  vi.useRealTimers();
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
      clock: data.clock,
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
    for (const path of ['plugins', 'plugins/artifacts', 'plugins/lock', VERSION]) {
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
    chmodSync(at('plugins/lock'), 0o500);
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    const pending = manager.enable('sample');
    await expect(pending).rejects.toMatchObject({ reason: 'STORE_UNAVAILABLE' });
    await expect(pending).rejects.toThrow('EACCES');
    await expect(pending).rejects.not.toThrow(data.base);
    chmodSync(at('plugins/lock'), 0o700);
    await expect(manager.enable('sample')).resolves.toMatchObject({ plugins: [{ enabled: true }] });
  });
});

describe('links', () => {
  it.each(['plugins', 'plugins/artifacts', 'plugins/lock', 'plugins/staging', 'plugins/recovery'])(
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
      // The lock may have been taken; nothing else has changed.
      const isLock = (name: unknown) => /^(lock\/)?\d+$/.test(String(name));
      expect(readdirSync(outside, { recursive: true }).filter((name) => !isLock(name))).toEqual(
        before.filter((name) => !isLock(name)),
      );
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
        writeFileSync(data.lockfile, '{"schemaVersion":2}');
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

describe('what a later change has created', () => {
  it('is not removed by an earlier one', async () => {
    const { store } = await install();
    const later = [
      '.plugins.lock.json.9.tmp',
      'plugins/recovery/.plugins.lock.json.9.tmp',
      'plugins/staging/9/plugin.mjs',
      `plugins/artifacts/other/1.0.0/9-${digests.artifactSha256}/plugin.mjs`,
    ];
    for (const path of later) {
      mkdirSync(at(path, '..'), { recursive: true });
      writeFileSync(at(path), 'x');
    }
    await store.recover();
    expect(data.files()).toEqual(expect.arrayContaining(later));
  });
});

describe('a store that was restored without its lock', () => {
  it('goes on with numbers that no installed version has', async () => {
    const { manager } = await install();
    await manager.install(installRequest({ version: '1.1.0' }));
    rmSync(at('plugins/lock'), { recursive: true });
    const { plugins } = await manager.install(installRequest({ version: '1.2.0' }));
    const numbers = plugins[0]?.versions.map(({ generation }) => generation) ?? [];
    expect(new Set(numbers).size).toBe(3);
    expect(Math.max(...numbers)).toBe(numbers.at(-1));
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

  it('of two processes: one is refused, and nothing is lost', async () => {
    const [one, two] = [await data.open(), await data.open()];
    const results = await Promise.allSettled([
      one.manager.install(installRequest({ id: 'one' })),
      two.manager.install(installRequest({ id: 'two' })),
    ]);
    const made = ['one', 'two'].filter((_, index) => results[index]?.status === 'fulfilled');
    expect(made.length).toBeGreaterThan(0);
    for (const result of results) {
      if (result.status === 'rejected')
        expect(result.reason).toMatchObject({ reason: 'STORE_BUSY' });
    }
    expect((await one.manager.status()).plugins.map(({ id }) => id)).toEqual(made);
  });

  it('are refused once the store is closed, which waits for the last one', async () => {
    const { manager } = await data.open();
    const pending = manager.install(installRequest());
    await manager.close();
    expect(existsSync(data.lockfile)).toBe(true);
    await expect(pending).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    await expect(reasonOf(manager.enable('sample'))).resolves.toBe('STORE_BUSY');
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
  });

  it('stop at a holder that was considered dead', async () => {
    const { store } = await install();
    const before = readFileSync(data.lockfile);
    // Its clock stands still, as that of a suspended process does.
    const suspended = await data.open({ clock: createFakeClock(data.clock.now()) });
    const pending = suspended.store.update(async () => {
      data.clock.advance(LEASE_MS);
      await store.recover();
      return { state: { plugins: [] } };
    });
    await expect(reasonOf(pending)).resolves.toBe('LOCK_LOST');
    expect(readFileSync(data.lockfile)).toEqual(before);
    expect(existsSync(at(VERSION, 'plugin.mjs'))).toBe(true);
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

describe('the lock', () => {
  const directory = () => at('lock');
  beforeEach(() => {
    mkdirSync(directory());
  });
  const acquire = () => acquireLease(directory(), data.clock);

  it('has one holder at a time', async () => {
    const lease = await acquire();
    await expect(reasonOf(acquire())).resolves.toBe('STORE_BUSY');
    lease.assertHeld();
    await lease.release();
    const next = await acquire();
    expect(() => {
      lease.assertHeld();
    }).toThrow('LOCK_LOST');
    next.assertHeld();
    // Only the latest file is left.
    expect(readdirSync(directory())).toEqual(['2']);
    await next.release();
  });

  it('goes to exactly one of many who want it at once', async () => {
    for (let round = 0; round < 20; round += 1) {
      const results = await Promise.allSettled(Array.from({ length: 6 }, acquire));
      const held = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      expect(held.length).toBeLessThanOrEqual(1);
      for (const lease of held) {
        lease.assertHeld();
        await lease.release();
      }
      // If all of them got in each other's way, a dead one's file may be left.
      data.clock.advance(LEASE_MS);
    }
  });

  it.each([
    [
      'a dead holder',
      () => {
        data.clock.advance(LEASE_MS);
      },
    ],
    [
      'a clock that was set back',
      () => {
        data.clock.advance(-3_600_000);
      },
    ],
  ])('is freed after %s', async (_name, pass) => {
    const dead = await acquire();
    data.clock.advance(LEASE_MS - 1);
    await expect(reasonOf(acquire())).resolves.toBe('STORE_BUSY');
    data.clock.advance(1 - LEASE_MS);
    pass();
    const next = await acquire();
    next.assertHeld();
    expect(() => {
      dead.assertHeld();
    }).toThrow('LOCK_LOST');
    // Too late, and harmless.
    await dead.release();
    next.assertHeld();
    await next.release();
  });

  it('is not trusted by its holder for as long as others respect it', async () => {
    const lease = await acquire();
    data.clock.advance(LEASE_MS - 1000);
    expect(() => {
      lease.assertHeld();
    }).toThrow('LOCK_LOST');
    await lease.release();
  });

  it('is renewed while it is held', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const lease = await acquire();
    for (let second = 0; second < 30; second += 3) {
      data.clock.advance(3000);
      vi.advanceTimersByTime(3000);
      await vi.waitFor(() => {
        expect(statSync(at('lock/1')).mtimeMs).toBe(data.clock.now());
        lease.assertHeld();
      });
    }
    await expect(reasonOf(acquire())).resolves.toBe('STORE_BUSY');
    await lease.release();
  });

  it('ignores other files', async () => {
    for (const name of ['0', '007', 'x', '99999999999999999999']) {
      writeFileSync(at('lock', name), '');
    }
    writeFileSync(at('lock/41'), '');
    utimesSync(at('lock/41'), 0, 0);
    const lease = await acquire();
    expect(existsSync(at('lock/42'))).toBe(true);
    await lease.release();
  });
});
