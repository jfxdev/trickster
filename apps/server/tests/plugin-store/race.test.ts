import type * as fsPromises from 'node:fs/promises';
import { cpSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication } from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease } from '../../src/infrastructure/plugin-store/lease.js';
import { captureLogs, ENV } from '../../../../tests/support/env.js';
import { dataDirectory, installRequest, reasonOf } from '../support/plugin-store.js';

// What another process does right after a file was opened or not found, or right before its times are set.
const other = vi.hoisted(
  (): {
    afterOpen?: ((path: string) => void) | undefined;
    afterNotFound?: ((path: string) => void) | undefined;
    beforeUtimes?: (() => void) | undefined;
  } => ({}),
);
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  return {
    ...original,
    open: async (path: string, flags: string | number, mode?: number) => {
      const handle = await original.open(path, flags, mode);
      other.afterOpen?.(path);
      return handle;
    },
    realpath: (path: string) =>
      original.realpath(path).catch((error: unknown) => {
        other.afterNotFound?.(path);
        throw error;
      }),
    utimes: (...args: Parameters<typeof original.utimes>) => {
      other.beforeUtimes?.();
      return original.utimes(...args);
    },
  };
});

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
});
afterEach(() => {
  other.afterOpen = undefined;
  other.afterNotFound = undefined;
  other.beforeUtimes = undefined;
  data.remove();
});

describe('a lockfile that is replaced while it is being opened', () => {
  const replaceOnOpen = (times: number) => {
    let left = times;
    other.afterOpen = (path) => {
      if (path !== data.lockfile || left-- <= 0) return;
      cpSync(data.lockfile, join(data.root, 'copy'));
      renameSync(join(data.root, 'copy'), data.lockfile);
    };
  };

  it('is read again', async () => {
    const { manager } = await data.open();
    await manager.install(installRequest());
    replaceOnOpen(3);
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
  });

  it.runIf(process.platform === 'linux')('is given up when that does not end', async () => {
    const { manager } = await data.open();
    await manager.install(installRequest());
    replaceOnOpen(Number.POSITIVE_INFINITY);
    await expect(reasonOf(manager.status())).resolves.toBe('LOCKFILE_INVALID');
  });
});

describe('a store in which another process makes the first change', () => {
  it('is not mistaken for one whose lockfile is gone', async () => {
    const elsewhere = dataDirectory();
    try {
      await (await elsewhere.open()).manager.install(installRequest());
      other.afterNotFound = (path) => {
        if (path !== data.lockfile) return;
        other.afterNotFound = undefined;
        cpSync(elsewhere.root, data.root, { recursive: true });
      };
      const { manager } = await data.open();
      await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
    } finally {
      elsewhere.remove();
    }
  });
});

describe('a lock that someone else gets first', () => {
  const later = () => {
    writeFileSync(join(data.root, '7'), '');
    utimesSync(join(data.root, '7'), data.clock.now() / 1000, data.clock.now() / 1000);
  };

  it.each<[string, () => void]>([
    [
      'has removed the outdated file',
      () => {
        rmSync(join(data.root, '1'));
        later();
      },
    ],
    ['has not removed it yet', later],
  ])('is busy when the winner %s', async (_name, act) => {
    other.beforeUtimes = () => {
      other.beforeUtimes = undefined;
      act();
    };
    await expect(reasonOf(acquireLease(data.root, data.clock))).resolves.toBe('STORE_BUSY');
  });
});

describe('a store that another process changes while the server starts', () => {
  it.each<[string, (act: () => void) => void]>([
    [
      'before the plugins are chosen',
      (act) => {
        other.beforeUtimes = act;
      },
    ],
    [
      'while they are verified',
      (act) => {
        other.afterOpen = (path) => {
          if (path.endsWith('manifest.json')) act();
        };
      },
    ],
  ])('%s: the new state is loaded', async (_name, when) => {
    const { manager } = await data.open();
    await manager.install(installRequest({ version: '1.0.0' }, 'start'));
    await manager.enable('sample');
    const copy = (from: string, to: string) => {
      for (const name of ['plugins.lock.json', 'plugins/artifacts']) {
        rmSync(join(to, name), { recursive: true, force: true });
        cpSync(join(from, name), join(to, name), { recursive: true });
      }
    };
    const [older, newer] = [join(data.base, 'older'), join(data.base, 'newer')];
    for (const directory of [older, newer])
      mkdirSync(join(directory, 'plugins'), { recursive: true });
    copy(data.root, older);
    // Replaces the version that runs: only 1.1.0 is left.
    await manager.remove('sample');
    await manager.install(installRequest({ version: '1.1.0' }, 'start'));
    await manager.enable('sample');
    copy(data.root, newer);
    copy(older, data.root);

    let changes = 0;
    when(() => {
      other.beforeUtimes = undefined;
      other.afterOpen = undefined;
      changes += 1;
      copy(newer, data.root);
    });
    const application = await createApplication({
      env: { ...ENV, TRICKSTER_PLUGIN_MODE: 'managed', TRICKSTER_DATA_DIR: data.root },
      scrapers: {
        create: () => {
          throw new Error('not used');
        },
      },
      logDestination: captureLogs().destination,
    });
    try {
      expect(changes).toBe(1);
      expect(application.registry.list()).toMatchObject([{ manifest: { version: '1.1.0' } }]);
    } finally {
      await application.stop();
    }
  });
});
