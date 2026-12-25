import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, statfsSync, statSync } from 'node:fs';
import { PluginManagementError } from '../../domain/managed-plugin.js';

export interface Ownership {
  /** Throws `LOCK_LOST` unless this process may still change the store. */
  assertHeld(): void;
  release(): void;
}

/** What is asked of the operating system. */
export interface LockingSystem {
  readonly platform: string;
  /** `f_type` of statfs(2). */
  readonly filesystemType: (path: string) => number;
  /** Tries to lock an open file. Returns whether it is locked now, or throws `PluginManagementError`. */
  readonly lock: (fd: number) => boolean;
}

/**
 * File systems of one machine, on which the kernel enforces the lock for everybody and frees it when its holder
 * dies. Not here, on purpose: NFS and SMB, where that depends on the server and on mount options, and everything in
 * user space (FUSE, 9p, virtiofs), where nobody can tell.
 */
const SUPPORTED: ReadonlySet<number> = new Set([
  0xef53, // ext2, ext3, ext4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0x2fc12fc1, // ZFS
  0xf2f52010, // F2FS
  0xca451a4e, // bcachefs
  0x01021994, // tmpfs
  0x794c7630, // overlayfs, the root of a container
]);

const LOCK_TIMEOUT_MS = 5000;

const unsupported = (message: string) => new PluginManagementError('STORE_UNSUPPORTED', message);

export const system: LockingSystem = {
  platform: process.platform,
  filesystemType: (path) => statfsSync(path).type,
  /**
   * Node.js cannot lock a file. The `flock` of util-linux can, and does it for a file that it inherits. Such a lock
   * belongs to the open file and not to the process, so it stays here when the program has ended.
   */
  lock: (fd) => {
    const { error, status } = spawnSync('flock', ['-x', '-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      // Nothing of the server's own environment, which has secrets and a path that could lead elsewhere.
      env: { PATH: '/usr/bin:/bin' },
      timeout: LOCK_TIMEOUT_MS,
    });
    if (error !== undefined && 'code' in error && error.code === 'ENOENT') {
      throw unsupported('the program flock of util-linux is needed to lock the data directory');
    }
    if (status !== 0 && status !== 1) {
      throw new PluginManagementError('STORE_UNAVAILABLE', 'the data directory cannot be locked');
    }
    return status === 0;
  },
};

/**
 * Makes this process the only one that may change a data directory, or throws at once. It stays so until `release`
 * or its end, however that comes. Nobody can take over from a process that is alive, even if it is suspended.
 *
 * The lock is on the directory itself, so there is no file that somebody could delete. The descriptor is closed in
 * every program this process starts, so a browser that outlives the server does not keep the lock.
 */
export function acquireOwnership(
  directory: string,
  { platform, filesystemType, lock }: LockingSystem = system,
): Ownership {
  if (platform !== 'linux') throw unsupported('managed plugins need Linux');
  const type = filesystemType(directory);
  if (!SUPPORTED.has(type)) {
    throw unsupported(
      `the data directory is on a file system that is not supported (type 0x${type.toString(16)})`,
    );
  }

  const open = () => openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  const fd = open();
  const own = fstatSync(fd, { bigint: true });
  let held = true;
  const release = (): void => {
    if (held) closeSync(fd);
    held = false;
  };
  const isInPlace = (): boolean => {
    const now = statSync(directory, { bigint: true, throwIfNoEntry: false });
    return now?.dev === own.dev && now.ino === own.ino;
  };

  try {
    if (!lock(fd)) {
      throw new PluginManagementError('STORE_BUSY', 'another server is using the data directory');
    }
    // A system that says yes to everybody must not pass for one that locks.
    const other = open();
    try {
      if (lock(other)) throw unsupported('the file system of the data directory does not lock');
    } finally {
      closeSync(other);
    }
  } catch (error) {
    release();
    throw error;
  }

  return Object.freeze({
    assertHeld() {
      if (held && isInPlace()) return;
      throw new PluginManagementError(
        'LOCK_LOST',
        'the data directory is no longer the one this server has locked; nothing was changed',
      );
    },
    release,
  });
}
