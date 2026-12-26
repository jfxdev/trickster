import { mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Logger } from '@trickster/sdk';
import type { PluginAddition, PluginStore } from '../../application/plugins/plugin-store.js';
import { findVersion, NO_PLUGINS } from '../../application/plugins/state.js';
import {
  PluginManagementError,
  type InstalledVersion,
  type PluginState,
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';
import type { PluginPin } from '../../domain/plugin.js';
import { FileProblem, readCanonicalFile, resolveRoot } from '../plugins/confined-file.js';
import { ARTIFACT_FILE, MANIFEST_FILE, verifyPlugin } from '../plugins/verify-plugin.js';
import {
  ensureDirectory,
  errno,
  replaceFile,
  storeFailure,
  syncDirectory,
  writeNewFile,
} from './files.js';
import { MAX_LOCKFILE_BYTES, parseLockfile, serializeLockfile } from './lockfile.js';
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

interface Committed {
  readonly state: PluginState;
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

const versionsOf = ({ plugins }: PluginState) =>
  plugins.flatMap(({ id, versions }) => versions.map((version) => ({ id, version })));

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
}: FilesystemPluginStoreOptions): Promise<PluginStore> {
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
      if (traces.length === 0) return { state: NO_PLUGINS };
      // Unless the first change has been made in the meantime.
      if (!isRetry) return load(true);
      throw new PluginManagementError(
        'LOCKFILE_MISSING',
        'the lockfile is gone, but there are plugins; restore it from a backup',
      );
    }
    return { state: parseLockfile(bytes, mode), bytes };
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

  /** Stages, verifies and promotes one version. Nothing refers to it until the commit. */
  async function add({ id, version, files }: PluginAddition): Promise<void> {
    const staging = `${STAGING}/${String(generation)}`;
    const staged = at(staging);
    try {
      await mkdir(staged, { mode: 0o700 });
      await writeNewFile(join(staged, MANIFEST_FILE), files.manifest, 0o400);
      await writeNewFile(join(staged, ARTIFACT_FILE), files.artifact, 0o400);
      await syncDirectory(staged);
      // Reads the files back, so that what is promoted is known to be what was approved.
      await check({ ...pinOf(id, version), path: staging });
    } catch (error) {
      // The next change would do it too, but a full disk should not have to wait for one.
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const target = at(versionPath(id, version));
    const parent = dirname(target);
    await ensureDirectory(dirname(parent));
    await ensureDirectory(parent);
    await rename(staged, target);
    await syncDirectory(parent);
  }

  async function check(pin: PluginPin): Promise<void> {
    try {
      await verifyPlugin(root, pin);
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
    for (const path of ['plugins', ARTIFACTS, STAGING, RECOVERY]) await ensureDirectory(at(path));
    generation = Math.max(generation, await sweep(committed.state)) + 1;
    if (committed.bytes === undefined) {
      const bytes = serializeLockfile(NO_PLUGINS, mode);
      await commit(bytes, undefined);
      committed = { ...committed, bytes };
    }

    const next = await change(committed.state, generation);
    if (next === undefined) return committed.state;
    const bytes = serializeLockfile(next.state, mode);
    // Before anything is stored: what cannot be read back must not be committed.
    const state = parseLockfile(bytes, mode);
    if (next.add !== undefined) await add(next.add);
    for (const addition of next.additions ?? []) await add(addition);
    if (next.beforeCommit !== undefined) await next.beforeCommit(sourceOf(state));
    // A repair changes nothing that one could want back, and the state before it leads to the
    // damaged files, which are about to be removed.
    const isRepair = versionsOf(committed.state).some(
      ({ id, version }) => id === next.add?.id && version.version === next.add.version.version,
    );
    await commit(bytes, isRepair ? bytes : committed.bytes);

    try {
      await sweep(state);
    } catch (error) {
      // The change has been made. The next one tries again.
      logger.warn('unused plugin files could not be removed yet', {
        reason: storeFailure(error).message,
      });
    }
    return state;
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
  const update: PluginStore['update'] = async (change) => {
    if (closed || pending >= MAX_PENDING) {
      throw new PluginManagementError(
        'STORE_BUSY',
        closed ? 'the server is stopping' : 'too many changes are waiting',
      );
    }
    pending += 1;
    const run = last.then(() => guarded(() => transact(change)));
    last = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      pending -= 1;
    }
  };

  const sourceOf = ({ plugins }: PluginState) => ({
    directory: root,
    allow: plugins
      .filter(({ enabled }) => enabled)
      .map((plugin) => pinOf(plugin.id, findVersion(plugin, plugin.desiredVersion))),
  });

  return Object.freeze<PluginStore>({
    read: () => guarded(async () => (await load()).state),
    update,
    verify: (id, version) => guarded(() => check(pinOf(id, version))),
    recover: async () => {
      await update(() => undefined);
    },
    activate(state) {
      const source = sourceOf(state);
      running = source.allow.map(({ path }) => path);
      return source;
    },
    async close() {
      closed = true;
      await last;
      ownership.release();
    },
  });
}
