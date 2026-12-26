import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { providerManifestSchema } from '@trickstarr/sdk';
import type { PluginPackage } from '../../application/plugins/plugin-store.js';
import { sameContent } from '../../application/plugins/state.js';
import type { PluginStoreLimits } from '../../application/plugins/settings.js';
import {
  PluginManagementError,
  type InstalledVersion,
  type PluginState,
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';
import { contentHasher } from '../content-hasher.js';
import {
  MAX_LOCKFILE_BYTES,
  readLockfileState,
  serializeLockfile,
  type Lockfile,
} from './lockfile.js';

const MAGIC = Buffer.from('TRICKSTR');
const HEADER_BYTES = MAGIC.length + 5;
const DIGEST_BYTES = 32;
export const BACKUP_SCHEMA_VERSION = 1;

export const versionsOf = ({ plugins }: PluginState) =>
  plugins.flatMap(({ id, versions }) => versions.map((version) => ({ id, version })));

function invalid(message: string): never {
  throw new PluginManagementError('BACKUP_INVALID', message);
}

function checkLimits(state: PluginState, limits: PluginStoreLimits): void {
  const size = versionsOf(state).reduce(
    (sum, { version }) => sum + version.manifestBytes + version.artifactBytes,
    0,
  );
  if (
    size > limits.maxTotalBytes ||
    state.plugins.length > limits.maxPlugins ||
    state.plugins.some(({ versions }) => versions.length > limits.maxVersionsPerPlugin)
  ) {
    throw new PluginManagementError('QUOTA_EXCEEDED', 'the backup exceeds plugin store limits');
  }
}

/** Verifies both exact file bytes and their agreement with the lockfile metadata. */
export function checkBackupFiles(
  id: string,
  version: InstalledVersion,
  files: PluginPackage,
): void {
  const { manifest, artifact } = files;
  if (
    manifest.byteLength !== version.manifestBytes ||
    artifact.byteLength !== version.artifactBytes ||
    !sameContent(version, {
      manifestSha256: contentHasher.sha256(manifest),
      artifactSha256: contentHasher.sha256(artifact),
    })
  ) {
    throw new PluginManagementError('DIGEST_MISMATCH', 'the files do not match the lockfile', id);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest));
  } catch {
    // Parser messages may quote file contents.
  }
  const result = providerManifestSchema.safeParse(value);
  if (
    !result.success ||
    result.data.id !== id ||
    result.data.version !== version.version ||
    result.data.sdk !== version.sdk
  ) {
    throw new PluginManagementError(
      'MANIFEST_INVALID',
      'the manifest disagrees with the lockfile',
      id,
    );
  }
}

/**
 * Format: magic, one-byte version, four-byte big-endian lockfile length, lockfile, each manifest
 * and bundle in lockfile order, SHA-256 of the preceding bytes. Closed framing, with no paths
 * or extraction rules. Both directions hold at most one package and the metadata in memory.
 */
export async function writeBackup(
  file: FileHandle,
  lock: Lockfile,
  mode: PluginStoreMode,
  readFiles: (id: string, version: InstalledVersion) => Promise<PluginPackage>,
): Promise<void> {
  const lockfile = serializeLockfile(lock.state, mode, lock.version);
  const ordered = readLockfileState(lockfile, mode);
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  header.writeUInt8(BACKUP_SCHEMA_VERSION, MAGIC.length);
  header.writeUInt32BE(lockfile.length, MAGIC.length + 1);
  const hash = createHash('sha256');
  const write = async (bytes: Uint8Array) => {
    hash.update(bytes);
    await file.writeFile(bytes);
  };

  await write(header);
  await write(lockfile);
  for (const { id, version } of versionsOf(ordered.state)) {
    const files = await readFiles(id, version);
    checkBackupFiles(id, version, files);
    await write(files.manifest);
    await write(files.artifact);
  }
  await file.writeFile(hash.digest());
}

/** A read can stop halfway through a network chunk. Put that remainder towards the next file. */
function reader(input: AsyncIterable<Uint8Array>, signal: AbortSignal) {
  const iterator = input[Symbol.asyncIterator]();
  const hash = createHash('sha256');
  let left: Uint8Array = new Uint8Array();

  async function take(size: number, checksum = true): Promise<Buffer> {
    const bytes = Buffer.allocUnsafe(size);
    let at = 0;
    while (at < size) {
      signal.throwIfAborted();
      if (left.length === 0) {
        const next = await iterator.next();
        if (next.done === true) invalid('the backup ended early');
        left = next.value;
      }
      const count = Math.min(left.length, size - at);
      bytes.set(left.subarray(0, count), at);
      left = left.subarray(count);
      at += count;
    }
    if (checksum) hash.update(bytes);
    return bytes;
  }

  return {
    take,
    async finish() {
      const expected = await take(DIGEST_BYTES, false);
      if (!expected.equals(hash.digest())) invalid('the backup checksum does not match');
      if (left.length !== 0 || (await iterator.next()).done !== true) {
        invalid('the backup has trailing bytes');
      }
      signal.throwIfAborted();
    },
    async close() {
      await iterator.return?.();
    },
  };
}

/** Stages verified versions. The caller can commit only after the file and its checksum are complete. */
export async function readBackup(
  input: AsyncIterable<Uint8Array>,
  mode: PluginStoreMode,
  limits: PluginStoreLimits,
  stage: (id: string, version: InstalledVersion, files: PluginPackage) => Promise<void>,
  signal: AbortSignal,
): Promise<Lockfile> {
  const file = reader(input, signal);
  try {
    const header = await file.take(HEADER_BYTES);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) invalid('this is not a Trickstarr backup');
    if (header.readUInt8(MAGIC.length) !== BACKUP_SCHEMA_VERSION) {
      invalid('this backup uses an unsupported format version');
    }
    const size = header.readUInt32BE(MAGIC.length + 1);
    if (size === 0 || size > MAX_LOCKFILE_BYTES) invalid('invalid backup lockfile size');
    const lock = readLockfileState(await file.take(size), mode);
    const { state } = lock;
    checkLimits(state, limits);
    for (const { id, version } of versionsOf(state)) {
      const files = {
        manifest: await file.take(version.manifestBytes),
        artifact: await file.take(version.artifactBytes),
      };
      checkBackupFiles(id, version, files);
      await stage(id, version, files);
    }
    await file.finish();
    return lock;
  } finally {
    await file.close();
  }
}
