import { renameSync } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PluginManagementError } from '../../domain/managed-plugin.js';

/** The code of a system error, such as `ENOENT`. */
export function errno(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('syscall' in error)) return undefined;
  return (error as NodeJS.ErrnoException).code;
}

const OUT_OF_SPACE = new Set(['ENOSPC', 'EDQUOT']);

/** Turns a file system error into a typed one, without the path it contains. */
export function storeFailure(error: unknown): Error {
  const code = errno(error);
  if (error instanceof PluginManagementError || code === undefined) return error as Error;
  return OUT_OF_SPACE.has(code)
    ? new PluginManagementError('DISK_FULL', 'there is no space left in the data directory')
    : new PluginManagementError('STORE_UNAVAILABLE', `the data directory cannot be used: ${code}`);
}

/** Makes additions, removals and renames in a directory survive a power failure. */
export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } catch (error) {
    // Some file systems cannot do this, and offer no other way either.
    if (errno(error) !== 'EINVAL') throw error;
  } finally {
    await handle.close();
  }
}

/** Creates a private directory below an existing one. An existing entry must be a real directory. */
export async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
    await syncDirectory(dirname(path));
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
    if (!(await lstat(path)).isDirectory()) {
      throw new PluginManagementError(
        'STORE_UNAVAILABLE',
        'something other than a directory is in the way in the data directory',
      );
    }
  }
}

/** Writes a file that must not exist yet, and waits until it is on the disk. */
export async function writeNewFile(path: string, bytes: Uint8Array, mode: number): Promise<void> {
  const handle = await open(path, 'wx', mode);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replaces a file atomically and durably: readers, and a restart after a crash, see either the old
 * or the new content. `confirm` runs right before the replacement and prevents it by throwing.
 */
export async function replaceFile(
  directory: string,
  name: string,
  bytes: Uint8Array,
  confirm: () => void,
): Promise<void> {
  // A fixed name, so that interrupted attempts cannot pile up.
  const temporary = join(directory, `.${name}.tmp`);
  await rm(temporary, { recursive: true, force: true });
  await writeNewFile(temporary, bytes, 0o600);
  // Synchronous, so that nothing else in this process can happen in between.
  confirm();
  renameSync(temporary, join(directory, name));
  await syncDirectory(directory);
}
