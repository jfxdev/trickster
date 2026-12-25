import type * as fsPromises from 'node:fs/promises';
import { cpSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease } from '../../src/infrastructure/plugin-store/lease.js';
import { dataDirectory, installRequest, reasonOf } from '../support/plugin-store.js';

// What another process does right after a file was opened, or right before its times are set.
const other = vi.hoisted(
  (): {
    afterOpen?: ((path: string) => void) | undefined;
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
