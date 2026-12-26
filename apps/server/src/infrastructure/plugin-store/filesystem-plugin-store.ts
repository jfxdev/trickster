import type { ReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Logger } from '@trickstarr/sdk';
import type {
  LockfilePreflight,
  PluginBackup,
  PluginPreflight,
} from '../../application/plugins/maintenance.js';
import type {
  PluginAddition,
  PluginPackage,
  PluginStore,
} from '../../application/plugins/plugin-store.js';
import type { PluginStoreLimits } from '../../application/plugins/settings.js';
import { findVersion, NO_PLUGINS, sameContent } from '../../application/plugins/state.js';
import {
  PluginManagementError,
  type InstalledVersion,
  type PluginState,
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';
import type { PluginPin } from '../../domain/plugin.js';
import { FileProblem, readCanonicalFile, resolveRoot } from '../plugins/confined-file.js';
import { ARTIFACT_FILE, MANIFEST_FILE, verifyPlugin } from '../plugins/verify-plugin.js';
import { checkBackupFiles, readBackup, versionsOf, writeBackup } from './backup.js';
import {
  ensureDirectory,
  errno,
  replaceFile,
  storeFailure,
  syncDirectory,
  writeNewFile,
} from './files.js';
import {
  LEGACY_LOCKFILE_VERSION,
  LOCKFILE_SCHEMA_VERSION,
  MAX_LOCKFILE_BYTES,
  parseLockfile,
  readLockfileState,
  serializeLockfile,
  type Lockfile,
} from './lockfile.js';
import { acquireOwnership, type Ownership } from './ownership.js';

export const LOCKFILE = 'plugins.lock.json';
const ARTIFACTS = 'plugins/artifacts';
const STAGING = 'plugins/staging';
const RECOVERY = 'plugins/recovery';
/** Of earlier versions, which had another kind of lock. */
const OLD_LOCK = 'plugins/lock';
const READ_ATTEMPTS = 10;
/** Changes that may wait for each other. */
const MAX_PENDING = 16;

export interface FilesystemPluginStoreOptions {
  /** An existing directory on a supported file system. */
  readonly directory: string;
  readonly logger: Logger;
  readonly mode?: PluginStoreMode;
}

export interface FilesystemPluginStore extends PluginStore {
  preflight(check: PluginPreflight): Promise<LockfilePreflight>;
  migrate(check: PluginPreflight): Promise<void>;
  backup(): Promise<PluginBackup>;
  restore(
    input: AsyncIterable<Uint8Array>,
    limits: PluginStoreLimits,
    preflight: PluginPreflight,
    signal: AbortSignal,
  ): Promise<void>;
}

interface Committed extends Lockfile {
  /** Absent before the first change. */
  readonly bytes?: Buffer;
}

/**
 * ID, version and digest have been validated, and contain nothing that is special in a path. No two
 * changes ever use the same path, not even for the same content.
 */
const versionPath = (id: string, version: InstalledVersion): string =>
  `${ARTIFACTS}/${id}/${version.version}/${String(version.generation)}-${version.artifactSha256}`;

const pinOf = (id: string, version: InstalledVersion) =>
  ({
    id,
    version: version.version,
    path: versionPath(id, version),
    manifestSha256: version.manifestSha256,
    artifactSha256: version.artifactSha256,
  }) satisfies PluginPin;

/** Unique to one change, and recognizable when it is left behind. */
const temporaryName = (generation: number): string => `.${LOCKFILE}.${String(generation)}.tmp`;
const TEMPORARY = /^\.plugins\.lock\.json\.\d+\.tmp$/;

/** The change that created the files at a path of `versionPath`. */
const generationOf = (path: string): number => Number(basename(path).split('-')[0]);

const desiredPins = (state: PluginState) =>
  state.plugins.flatMap((plugin) =>
    plugin.enabled ? [pinOf(plugin.id, findVersion(plugin, plugin.desiredVersion))] : [],
  );

async function list(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') return [];
    throw error;
  }
}

async function removeIfEmpty(directory: string): Promise<void> {
  try {
    await rmdir(directory);
  } catch (error) {
    // Someone has put something into it, or removed it.
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(errno(error) ?? '')) throw error;
  }
}

/**
 * Opens the plugin store below a data directory, and makes this process its only owner until it is closed. Rejects
 * at once with `STORE_BUSY` if there is another one, and with `STORE_UNSUPPORTED` if nobody could be sure of that.
 * See ADR 016 for its layout and transactions.
 */
export async function openFilesystemPluginStore({
  directory,
  logger,
  mode = 'managed',
}: FilesystemPluginStoreOptions): Promise<FilesystemPluginStore> {
  const root = await resolveRoot(directory).catch(() => {
    throw new PluginManagementError(
      'STORE_UNAVAILABLE',
      'the data directory must be the absolute path of an existing directory',
    );
  });
  const at = (path: string): string => join(root, path);

  let ownership: Ownership;
  try {
    ownership = acquireOwnership(root);
  } catch (error) {
    throw storeFailure(error);
  }
  /** Files that this process runs. They stay, whatever becomes of the plugin, until the store is opened again. */
  let running: readonly string[] = [];
  /** Number of the last change. */
  let generation = 0;

  /**
   * A change may replace the lockfile while it is being opened, which looks like an attempt to
   * redirect the reader. Unlike one, it is over by the next attempt.
   */
  async function readLockfile(attempts = READ_ATTEMPTS): Promise<Buffer> {
    try {
      return await readCanonicalFile(at(LOCKFILE), 'the lockfile', MAX_LOCKFILE_BYTES);
    } catch (error) {
      const again = error instanceof FileProblem && error.code === 'UNSAFE_PATH' && attempts > 1;
      if (!again) throw error;
      return readLockfile(attempts - 1);
    }
  }

  async function load(isRetry = false): Promise<Committed> {
    let bytes: Buffer;
    try {
      bytes = await readLockfile();
    } catch (error) {
      if (!(error instanceof FileProblem)) throw error;
      if (error.code !== 'NOT_FOUND') {
        throw new PluginManagementError('LOCKFILE_INVALID', error.message);
      }
      // The first change writes a lockfile before it stores anything, so these cannot be there first.
      const traces = [...(await list(at(ARTIFACTS))), ...(await list(at(RECOVERY)))];
      if (traces.length === 0) return { state: NO_PLUGINS, version: LEGACY_LOCKFILE_VERSION };
      // Unless the first change has been made in the meantime.
      if (!isRetry) return load(true);
      throw new PluginManagementError(
        'LOCKFILE_MISSING',
        'the lockfile is gone, but there are plugins; restore it from a backup',
      );
    }
    return { ...readLockfileState(bytes, mode), bytes };
  }

  /**
   * The files of a repair that was interrupted before its commit. The copy of the lockfile leads to
   * them already, and is of no use without them. A copy that cannot be read leads nowhere.
   */
  async function unfinishedRepairs(state: PluginState): Promise<string[]> {
    let copy: PluginState;
    try {
      const path = join(at(RECOVERY), LOCKFILE);
      copy = parseLockfile(await readCanonicalFile(path, 'the copy', MAX_LOCKFILE_BYTES), mode);
    } catch (error) {
      if (error instanceof FileProblem || error instanceof PluginManagementError) return [];
      throw error;
    }
    const nameOf = (id: string, { version }: InstalledVersion): string => `${id}/${version}`;
    const installed = new Set(versionsOf(state).map(({ id, version }) => nameOf(id, version)));
    return versionsOf(copy)
      .filter(({ id, version }) => installed.has(nameOf(id, version)))
      .map(({ id, version }) => versionPath(id, version));
  }

  /**
   * Removes everything that is neither installed nor running. Links are removed, not followed. Returns the
   * highest number that is in use.
   */
  async function sweep(state: PluginState): Promise<number> {
    const wanted = [
      ...versionsOf(state).map(({ id, version }) => versionPath(id, version)),
      ...(await unfinishedRepairs(state)),
      ...running,
    ];
    const visit = async (parent: string, depth: number): Promise<void> => {
      for (const entry of await list(at(parent))) {
        const path = `${parent}/${entry.name}`;
        if (wanted.includes(path)) continue;
        const leadsToWanted = depth > 0 && wanted.some((used) => used.startsWith(`${path}/`));
        if (entry.isDirectory() && depth > 0) await visit(path, depth - 1);
        if (leadsToWanted) continue;
        if (entry.isDirectory() && depth > 0) await removeIfEmpty(at(path));
        else await rm(at(path), { recursive: true, force: true });
      }
    };
    await visit(STAGING, 0);
    await visit(ARTIFACTS, 2);
    await rm(at(OLD_LOCK), { recursive: true, force: true });
    for (const directory of [root, at(RECOVERY)]) {
      for (const { name } of await list(directory)) {
        if (TEMPORARY.test(name)) await rm(join(directory, name), { recursive: true, force: true });
      }
    }
    return Math.max(0, ...wanted.map((path) => generationOf(path)));
  }

  /** Makes `next` the committed state, and keeps `copy` to go back to. */
  async function commit(next: Buffer, copy: Buffer | undefined): Promise<void> {
    const temporary = temporaryName(generation);
    const confirm = (): void => {
      ownership.assertHeld();
    };
    if (copy !== undefined) {
      const recovery = at(RECOVERY);
      await replaceFile(join(recovery, LOCKFILE), join(recovery, temporary), copy, confirm);
      await syncDirectory(recovery);
    }
    await replaceFile(at(LOCKFILE), at(temporary), next, confirm);
    try {
      await syncDirectory(root);
    } catch {
      // Whatever the cause is, this is not one of the failures that change nothing.
      throw new PluginManagementError(
        'STORE_UNAVAILABLE',
        'the change was written, but may not last; check the status',
      );
    }
  }

  async function writePackage(path: string, files: PluginPackage): Promise<void> {
    await mkdir(path, { mode: 0o700 });
    await writeNewFile(join(path, MANIFEST_FILE), files.manifest, 0o400);
    await writeNewFile(join(path, ARTIFACT_FILE), files.artifact, 0o400);
    await syncDirectory(path);
  }

  async function promote(from: string, id: string, version: InstalledVersion): Promise<void> {
    const target = at(versionPath(id, version));
    const parent = dirname(target);
    await ensureDirectory(dirname(parent));
    await ensureDirectory(parent);
    await rename(from, target);
    await syncDirectory(parent);
  }

  async function ensureStoreDirectories(): Promise<void> {
    for (const path of ['plugins', ARTIFACTS, STAGING, RECOVERY]) await ensureDirectory(at(path));
  }

  /** Stages, verifies and promotes one version. Nothing refers to it until the commit. */
  async function add({ id, version, files }: PluginAddition): Promise<void> {
    const staging = `${STAGING}/${String(generation)}`;
    const staged = at(staging);
    try {
      await writePackage(staged, files);
      // Reads the files back, so that what is promoted is known to be what was approved.
      await checked({ ...pinOf(id, version), path: staging });
    } catch (error) {
      // The next change would do it too, but a full disk should not have to wait for one.
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    await promote(staged, id, version);
  }

  async function checked(pin: PluginPin, directory = root) {
    try {
      return await verifyPlugin(directory, pin);
    } catch (error) {
      if (!(error instanceof FileProblem)) throw error;
      throw new PluginManagementError('ARTIFACT_INVALID', error.message, pin.id);
    }
  }

  async function transact(change: Parameters<PluginStore['update']>[0]): Promise<PluginState> {
    // Before anything is written. An unusable lockfile is refused here, too.
    ownership.assertHeld();
    let committed = await load();
    // First of all makes sure that they are no links, which the cleanup would follow.
    await ensureStoreDirectories();
    generation = Math.max(generation, await sweep(committed.state)) + 1;
    if (committed.bytes === undefined) {
      const bytes = serializeLockfile(NO_PLUGINS, mode);
      await commit(bytes, undefined);
      committed = { ...committed, bytes };
    }

    const next = await change(committed.state, generation);
    if (next === undefined) return committed.state;
    const bytes = serializeLockfile(next.state, mode, committed.version);
    // Before anything is stored: what cannot be read back must not be committed.
    const state = parseLockfile(bytes, mode);
    const additions = [...(next.add === undefined ? [] : [next.add]), ...(next.additions ?? [])];
    for (const addition of additions) await add(addition);
    if (next.beforeCommit !== undefined) await next.beforeCommit(sourceOf(state));
    // After a repair, the state before it leads to the damaged files, which are about to be removed.
    const isRepair = versionsOf(committed.state).some(({ id, version }) =>
      additions.some((added) => added.id === id && added.version.version === version.version),
    );
    await commit(bytes, isRepair ? bytes : committed.bytes);

    await cleanUp(state);
    return state;
  }

  async function cleanUp(state: PluginState): Promise<void> {
    try {
      await sweep(state);
    } catch (error) {
      // The change has been made. The next one tries again.
      logger.warn('unused plugin files could not be removed yet', {
        reason: storeFailure(error).message,
      });
    }
  }

  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw storeFailure(error);
    }
  };

  let closed = false;
  let pending = 0;
  let last: Promise<unknown> = Promise.resolve();
  const exclusive = async <T>(work: () => Promise<T>): Promise<T> => {
    if (closed || pending >= MAX_PENDING) {
      throw new PluginManagementError(
        'STORE_BUSY',
        closed ? 'the server is stopping' : 'too many changes are waiting',
      );
    }
    pending += 1;
    const run = last.then(() => guarded(work));
    last = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      pending -= 1;
    }
  };

  const sourceOf = (state: PluginState) => ({
    directory: root,
    allow: desiredPins(state),
  });

  /** Only a readable legacy/corrupt file or a missing file may be replaced in recovery. */
  async function beforeRestore(): Promise<Committed> {
    try {
      return await load();
    } catch (error) {
      if (!(error instanceof PluginManagementError)) throw error;
      if (error.reason === 'LOCKFILE_MISSING')
        return { state: NO_PLUGINS, version: LEGACY_LOCKFILE_VERSION };
      if (error.reason !== 'LOCKFILE_INVALID') throw error;
      // Refuse a symbolic link or an unreadable/oversize file instead of attempting to save it.
      const bytes = await readLockfile().catch(() => {
        throw error;
      });
      return { state: NO_PLUGINS, version: LEGACY_LOCKFILE_VERSION, bytes };
    }
  }

  /**
   * Removes what a failed restore has promoted, since a full disk should not have to wait for the next change.
   * Keeps it if the lockfile refers to it already, or if that cannot be ruled out.
   */
  async function withdraw(promoted: readonly string[], next: Buffer): Promise<void> {
    try {
      ownership.assertHeld();
      const current = await readLockfile().catch((error: unknown) => {
        if (error instanceof FileProblem && error.code === 'NOT_FOUND') return undefined;
        throw error;
      });
      if (current?.equals(next) === true) return;
      for (const path of promoted) {
        await rm(at(path), { recursive: true, force: true });
        await removeIfEmpty(at(dirname(path)));
        await removeIfEmpty(at(dirname(dirname(path))));
      }
    } catch (error) {
      logger.warn('files of a failed restore could not be removed yet', {
        reason: error instanceof FileProblem ? error.message : storeFailure(error).message,
      });
    }
  }

  async function restore(
    input: AsyncIterable<Uint8Array>,
    limits: PluginStoreLimits,
    preflight: PluginPreflight,
    signal: AbortSignal,
  ): Promise<void> {
    ownership.assertHeld();
    const before = await beforeRestore();
    await ensureStoreDirectories();
    const directory = await mkdtemp(join(at(STAGING), 'restore-'));
    try {
      const paths = new Map<string, string>();
      const keyOf = (id: string, version: string) => `${id}/${version}`;
      const installed = new Map(
        versionsOf(before.state).map(({ id, version }) => [keyOf(id, version.version), version]),
      );
      const { state, version: archiveVersion } = await readBackup(
        input,
        mode,
        limits,
        async (id, version, files) => {
          // As for an installation: a version that an operator has seen never becomes other code. In declarative
          // mode, the declaration names the content.
          const known = installed.get(keyOf(id, version.version));
          if (mode === 'managed' && known !== undefined && !sameContent(known, version)) {
            throw new PluginManagementError(
              'VERSION_CONFLICT',
              'the backup has other content for an installed version; remove the plugin first',
              id,
            );
          }
          const path = String(paths.size + 1);
          await writePackage(join(directory, path), files);
          await checked({ ...pinOf(id, version), path }, directory);
          paths.set(keyOf(id, version.version), path);
        },
        signal,
      );
      await preflight(
        {
          directory,
          allow: state.plugins.flatMap((plugin) =>
            plugin.enabled
              ? [
                  {
                    ...pinOf(plugin.id, findVersion(plugin, plugin.desiredVersion)),
                    path: paths.get(keyOf(plugin.id, plugin.desiredVersion)),
                  },
                ]
              : [],
          ),
        },
        state,
      );
      signal.throwIfAborted();

      // Reserve a fresh generation, even if a damaged lockfile cannot account for the old files.
      generation =
        Math.max(
          generation,
          Date.now(),
          ...versionsOf(before.state).map(({ version }) => version.generation),
        ) + 1;
      const next: PluginState = {
        plugins: state.plugins.map((plugin) => ({
          ...plugin,
          versions: plugin.versions.map((version) => ({ ...version, generation })),
        })),
      };
      const bytes = serializeLockfile(next, mode, archiveVersion);
      if (before.bytes === undefined && versionsOf(next).length > 0) {
        try {
          // Leave the initial empty state readable even if the process dies in the first promotion.
          // If a missing lockfile already needs recovery, preserve its absence up to the commit.
          await load();
          await commit(serializeLockfile(NO_PLUGINS, mode), undefined);
        } catch (error) {
          if (!(error instanceof PluginManagementError) || error.reason !== 'LOCKFILE_MISSING') {
            throw error;
          }
        }
      }
      const promoted: string[] = [];
      try {
        for (const { id, version } of versionsOf(next)) {
          const path = paths.get(keyOf(id, version.version));
          if (path === undefined) throw new Error('No staged files for a restored version');
          promoted.push(versionPath(id, version));
          await promote(join(directory, path), id, version);
        }
        signal.throwIfAborted();
        await commit(bytes, before.bytes);
      } catch (error) {
        await withdraw(promoted, bytes);
        throw error;
      }
      await cleanUp(next);
    } finally {
      // After the commit this is only cleanup. The next normal store recovery also removes leftovers.
      await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    }
  }

  async function readPackage(id: string, version: InstalledVersion): Promise<PluginPackage> {
    const { manifestFile: manifest, artifact } = await checked(pinOf(id, version));
    return { manifest, artifact };
  }

  async function migrate(preflight: PluginPreflight): Promise<void> {
    ownership.assertHeld();
    const before = await load();
    if (before.bytes === undefined || before.version === LOCKFILE_SCHEMA_VERSION) return;
    await preflight(sourceOf(before.state), before.state);
    for (const { id, version } of versionsOf(before.state)) {
      checkBackupFiles(id, version, await readPackage(id, version));
    }
    await ensureStoreDirectories();
    generation = Math.max(generation, Date.now()) + 1;
    await commit(serializeLockfile(before.state, mode, LOCKFILE_SCHEMA_VERSION), before.bytes);
  }

  let backupStream: ReadStream | undefined;
  async function backup(): Promise<PluginBackup> {
    if (backupStream !== undefined) {
      throw new PluginManagementError('STORE_BUSY', 'there is a backup download in progress');
    }
    ownership.assertHeld();
    const lock = await load();
    await ensureStoreDirectories();
    const directory = await mkdtemp(join(at(STAGING), 'backup-'));
    try {
      const path = join(directory, 'backup');
      const file = await open(path, 'wx', 0o600);
      try {
        await writeBackup(file, lock, mode, readPackage);
        const { size } = await file.stat();
        const download = await open(path, 'r');
        const stream = download.createReadStream();
        backupStream = stream;
        const release = () => {
          if (backupStream === stream) backupStream = undefined;
        };
        stream.once('end', release);
        stream.once('close', release);
        return { bytes: stream, size, close: () => stream.destroy() };
      } finally {
        await file.close();
      }
    } finally {
      // The stream holds its own descriptor. Unlink the private export before serving it.
      await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    }
  }

  return Object.freeze<FilesystemPluginStore>({
    read: () => guarded(async () => (await load()).state),
    update: (change) => exclusive(() => transact(change)),
    verify: (id, version) =>
      guarded(async () => {
        await checked(pinOf(id, version));
      }),
    preflight: (check) =>
      exclusive(async () => {
        const { state, version, bytes } = await load();
        await check(sourceOf(state), state);
        return {
          lockfileVersion: version,
          migrationAvailable: bytes !== undefined && version === LEGACY_LOCKFILE_VERSION,
        };
      }),
    backup: () => exclusive(backup),
    migrate: (check) => exclusive(() => migrate(check)),
    restore: (...args) => exclusive(() => restore(...args)),
    recover: async () => {
      await exclusive(() => transact(() => undefined));
    },
    activate(state) {
      const source = sourceOf(state);
      running = source.allow.map(({ path }) => path);
      return source;
    },
    async close() {
      closed = true;
      await last;
      backupStream?.destroy();
      ownership.release();
    },
  });
}
