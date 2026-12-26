import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { openFilesystemPluginStore, PluginManagementError } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireOwnership,
  system,
  type LockingSystem,
  type Ownership,
} from '../../src/infrastructure/plugin-store/ownership.js';

vi.mock('node:child_process', { spy: true });

let base: string;
let directory: string;
const held: Ownership[] = [];
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-ownership-')));
  directory = join(base, 'data');
  mkdirSync(directory);
});
afterEach(() => {
  for (const ownership of held.splice(0)) ownership.release();
  vi.mocked(spawnSync).mockReset();
  rmSync(base, { recursive: true, force: true });
});

const acquire = (changes: Partial<LockingSystem> = {}) => {
  const ownership = acquireOwnership(directory, { ...system, ...changes });
  held.push(ownership);
  return ownership;
};
const reasonOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof PluginManagementError) return error.reason;
    throw error;
  }
  return 'none';
};
/** Descriptors of this process that lead to the data directory. */
const descriptors = () =>
  readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return realpathSync(`/proc/self/fd/${fd}`) === directory;
    } catch {
      return false;
    }
  });

describe('ownership of a data directory', () => {
  it('has one holder, and is free after its release', () => {
    const first = acquire();
    for (let attempt = 0; attempt < 3; attempt += 1) expect(reasonOf(acquire)).toBe('STORE_BUSY');
    first.assertHeld();
    first.release();
    const second = acquire();
    // The late release of the first one must not touch what the second one has.
    first.release();
    second.assertHeld();
    expect(reasonOf(acquire)).toBe('STORE_BUSY');
    expect(
      reasonOf(() => {
        first.assertHeld();
      }),
    ).toBe('LOCK_LOST');
  });

  it('leaves nothing in the directory, and no descriptor when it is refused', () => {
    acquire();
    expect(reasonOf(acquire)).toBe('STORE_BUSY');
    expect(readdirSync(directory)).toEqual([]);
    expect(descriptors()).toHaveLength(1);
  });

  it('ends when the directory is replaced or gone', () => {
    const ownership = acquire();
    renameSync(directory, join(base, 'moved'));
    expect(
      reasonOf(() => {
        ownership.assertHeld();
      }),
    ).toBe('LOCK_LOST');
    mkdirSync(directory);
    expect(
      reasonOf(() => {
        ownership.assertHeld();
      }),
    ).toBe('LOCK_LOST');
  });

  it('is asked for without the environment of the server', () => {
    acquire();
    for (const [program, , options] of vi.mocked(spawnSync).mock.calls) {
      expect([program, options]).toMatchObject(['flock', { env: { PATH: '/usr/bin:/bin' } }]);
    }
  });
});

describe('ownership is refused', () => {
  it.each([
    ['NFS', 0x6969],
    ['SMB', 0xff534d42],
    ['FUSE', 0x65735546],
    ['9p', 0x01021997],
    ['something unknown', 1],
  ])('on %s, before anything is locked', (_name, type) => {
    const lock = vi.fn(() => true);
    expect(reasonOf(() => acquire({ filesystemType: () => type, lock }))).toBe('STORE_UNSUPPORTED');
    expect(lock).not.toHaveBeenCalled();
    expect(() => acquire({ filesystemType: () => type })).toThrow(`0x${type.toString(16)}`);
  });

  it('on a file system that really is another one', () => {
    expect(reasonOf(() => acquireOwnership('/proc'))).toBe('STORE_UNSUPPORTED');
  });

  it('on other operating systems', () => {
    expect(reasonOf(() => acquire({ platform: 'darwin' }))).toBe('STORE_UNSUPPORTED');
  });

  it('where everybody gets the lock', () => {
    expect(reasonOf(() => acquire({ lock: () => true }))).toBe('STORE_UNSUPPORTED');
    expect(descriptors()).toEqual([]);
  });

  it.each<[string, object, string]>([
    [
      'without the program',
      { status: null, error: Object.assign(new Error(), { code: 'ENOENT' }) },
      'STORE_UNSUPPORTED',
    ],
    [
      'when the program does not end',
      { status: null, error: Object.assign(new Error(), { code: 'ETIMEDOUT' }) },
      'STORE_UNAVAILABLE',
    ],
    ['when the program fails', { status: 71 }, 'STORE_UNAVAILABLE'],
  ])('%s', (_name, result, reason) => {
    vi.mocked(spawnSync).mockReturnValue(result as ReturnType<typeof spawnSync>);
    expect(reasonOf(acquire)).toBe(reason);
    expect(descriptors()).toEqual([]);
  });

  it('for a second store, which can be opened once the first one is closed', async () => {
    const open = () => openFilesystemPluginStore({ directory, logger: createFakeLogger() });
    const first = await open();
    await expect(open()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
    await expect(open()).rejects.not.toThrow(directory);
    await first.close();
    await (await open()).close();
  });

  it('for all but one of many who start at once', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        openFilesystemPluginStore({ directory, logger: createFakeLogger() }),
      ),
    );
    const stores = results.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []));
    expect(stores).toHaveLength(1);
    await stores[0]?.close();
  });
});
