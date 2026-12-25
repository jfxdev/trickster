import type * as fsPromises from 'node:fs/promises';
import { cpSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataDirectory, installRequest, reasonOf } from '../support/plugin-store.js';

// What a change does right after a reader has opened a file or not found it.
const other = vi.hoisted(
  (): {
    afterOpen?: ((path: string) => void) | undefined;
    afterNotFound?: ((path: string) => void) | undefined;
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
  };
});

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
});
afterEach(() => {
  other.afterOpen = undefined;
  other.afterNotFound = undefined;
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

describe('a store in which the first change is made during a read', () => {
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
