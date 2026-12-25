import { constants } from 'node:fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { PluginProblemCode } from '../../domain/plugin.js';

/** A file problem, before it is known which plugin it belongs to. */
export class FileProblem extends Error {
  readonly code: PluginProblemCode;

  constructor(code: PluginProblemCode, message: string) {
    super(message);
    this.code = code;
  }
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SEGMENTS = 8;

/** Accepts plain relative paths only: no `..`, hidden names, absolute paths or backslashes. */
export function isSafeRelativePath(path: string): boolean {
  const segments = path.split('/');
  return segments.length <= MAX_SEGMENTS && segments.every((segment) => SEGMENT.test(segment));
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Returns the canonical plugin directory. It is the operator's own setting, so links that lead to
 * it are followed once, here. Below it no link is accepted.
 */
export async function resolveRoot(directory: string | undefined): Promise<string> {
  if (directory === undefined) {
    throw new FileProblem('DIRECTORY_INVALID', 'plugins are allowed but no directory is set');
  }
  if (!isAbsolute(directory)) {
    throw new FileProblem('DIRECTORY_INVALID', 'the plugin directory must be an absolute path');
  }
  try {
    const root = await realpath(directory);
    if ((await lstat(root)).isDirectory()) return root;
  } catch {
    // Reported below, without the path.
  }
  throw new FileProblem('DIRECTORY_INVALID', 'the plugin directory cannot be read');
}

async function readBounded(handle: FileHandle, name: string, maxBytes: number): Promise<Buffer> {
  if (!(await handle.stat()).isFile()) {
    throw new FileProblem('UNREADABLE', `${name} is not a regular file`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // `end` is inclusive, so this reads at most one byte too many, even from a growing file.
  for await (const chunk of handle.createReadStream({ end: maxBytes, autoClose: false })) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  if (size > maxBytes) throw new FileProblem('TOO_LARGE', `${name} is too large`);
  return Buffer.concat(chunks);
}

/**
 * Asks the kernel where an open file is. Unlike a check by path, this cannot be misled by a
 * directory that was swapped for a link in the meantime. Only Linux, the deployment platform,
 * offers it; elsewhere the check by path has to do.
 */
async function isOpenedAt(handle: FileHandle, path: string): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  const actual = await readlink(`/proc/self/fd/${String(handle.fd)}`).catch(() => undefined);
  return actual === path;
}

/**
 * Reads the regular file at `expected`, a path whose directory has been made canonical. A symbolic
 * link anywhere changes the canonical path and is refused, before anything is read.
 *
 * The file itself can still change later. Callers must verify the returned bytes, and use them
 * rather than read again.
 */
export async function readCanonicalFile(
  expected: string,
  name: string,
  maxBytes: number,
): Promise<Buffer> {
  let handle: FileHandle | undefined;
  try {
    if ((await realpath(expected)) !== expected) {
      throw new FileProblem('UNSAFE_PATH', `${name} is reached through a symbolic link`);
    }
    // Non-blocking, so that opening a named pipe cannot hang startup.
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    handle = await open(expected, flags);
    if (!(await isOpenedAt(handle, expected))) {
      throw new FileProblem('UNSAFE_PATH', `${name} was moved while it was being opened`);
    }
    return await readBounded(handle, name, maxBytes);
  } catch (error) {
    if (error instanceof FileProblem) throw error;
    const missing = errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR';
    if (missing) throw new FileProblem('NOT_FOUND', `${name} does not exist`);
    if (errno(error) === 'ELOOP') {
      throw new FileProblem('UNSAFE_PATH', `${name} is reached through a symbolic link`);
    }
    throw new FileProblem('UNREADABLE', `${name} cannot be read`);
  } finally {
    await handle?.close();
  }
}

/** Reads one file below a canonical `root`. Every component must be a real directory entry. */
export async function readConfinedFile(
  root: string,
  path: string,
  name: string,
  maxBytes: number,
): Promise<Buffer> {
  if (!isSafeRelativePath(path)) {
    throw new FileProblem(
      'UNSAFE_PATH',
      'the path must be a plain path below the plugin directory',
    );
  }
  return readCanonicalFile(join(root, path, name), name, maxBytes);
}
