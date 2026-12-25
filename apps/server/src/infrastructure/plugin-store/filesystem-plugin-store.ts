import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock, Logger } from '@trickster/sdk';
import type {
  PluginChange,
  PluginStore,
  StoredPlugin,
} from '../../application/plugins/plugin-store.js';
import { NO_PLUGINS } from '../../application/plugins/state.js';
import { PluginManagementError, type PluginState } from '../../domain/managed-plugin.js';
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
import { acquireLease, type Lease } from './lease.js';
import { MAX_LOCKFILE_BYTES, parseLockfile, serializeLockfile } from './lockfile.js';

export const LOCKFILE = 'plugins.lock.json';
const ARTIFACTS = 'plugins/artifacts';
const STAGING = 'plugins/staging';
const READ_ATTEMPTS = 10;
/** Changes of this process that may wait for each other. */
const MAX_PENDING = 16;

export interface FilesystemPluginStoreOptions {
  /** An existing directory that is writable and belongs to one server. */
  readonly directory: string;
  readonly clock: Clock;
  readonly logger: Logger;
}

interface Committed {
  readonly state: PluginState;
  /** Absent before the first change. */
  readonly bytes?: Buffer;
}

/** ID, version and digest have been validated, and contain nothing that is special in a path. */
const versionPath = ({ id, version, artifactSha256 }: StoredPlugin): string =>
  `${ARTIFACTS}/${id}/${version}/${artifactSha256}`;

const pinOf = (plugin: StoredPlugin): PluginPin => ({
  id: plugin.id,
  path: versionPath(plugin),
  manifestSha256: plugin.manifestSha256,
  artifactSha256: plugin.artifactSha256,
});

async function list(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errno(error) === 'ENOENT') return [];
    throw error;
  }
}

/** Opens the plugin store below a data directory. See ADR 016 for its layout and transactions. */
export async function openFilesystemPluginStore({
  directory,
  clock,
  logger,
}: FilesystemPluginStoreOptions): Promise<PluginStore> {
  const root = await resolveRoot(directory).catch(() => {
    throw new PluginManagementError(
      'STORE_UNAVAILABLE',
      'the data directory must be the absolute path of an existing directory',
    );
  });
  const at = (path: string): string => join(root, path);

  /**
   * Another process may replace the lockfile while it is being opened, which looks like an attempt to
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

  async function load(): Promise<Committed> {
    let bytes: Buffer;
    try {
      bytes = await readLockfile();
    } catch (error) {
      if (!(error instanceof FileProblem)) throw error;
      if (error.code !== 'NOT_FOUND') {
        throw new PluginManagementError('LOCKFILE_INVALID', error.message);
      }
      // The first change writes a lockfile before anything else, so these cannot be there first.
      const traces = [...(await list(at(ARTIFACTS))), ...(await list(at('plugins/recovery')))];
      if (traces.length === 0) return { state: NO_PLUGINS };
      throw new PluginManagementError(
        'LOCKFILE_MISSING',
        'the lockfile is gone, but there are plugins; restore it from a backup',
      );
    }
    return { state: parseLockfile(bytes), bytes };
  }

  /** Removes everything that no installed version refers to. Links are removed, not followed. */
  async function sweep({ plugins }: PluginState): Promise<void> {
    const discard = (...path: string[]) => rm(join(...path), { recursive: true, force: true });
    for (const { name } of await list(at(STAGING))) await discard(at(STAGING), name);

    const wanted = new Set<string>();
    for (const plugin of plugins) {
      for (const version of plugin.versions) {
        const path = versionPath({ id: plugin.id, ...version });
        // The version and its parents.
        for (let end = path.length; end > ARTIFACTS.length; end = path.lastIndexOf('/', end - 1)) {
          wanted.add(path.slice(0, end));
        }
      }
    }
    const visit = async (parent: string, depth: number): Promise<void> => {
      for (const entry of await list(at(parent))) {
        const path = `${parent}/${entry.name}`;
        if (!wanted.has(path)) await discard(at(path));
        else if (depth > 1 && entry.isDirectory()) await visit(path, depth - 1);
      }
    };
    await visit(ARTIFACTS, 3);
  }

  async function commit(next: Buffer, { bytes }: Committed, lease: Lease): Promise<void> {
    if (bytes !== undefined) {
      await replaceFile(at('plugins/recovery'), LOCKFILE, bytes, () => {
        lease.assertHeld();
      });
    }
    await replaceFile(root, LOCKFILE, next, () => {
      lease.assertHeld();
    });
  }

  /** Stages, verifies and promotes one version. Nothing refers to it until the commit. */
  async function add(
    { files, ...plugin }: NonNullable<PluginChange['add']>,
    lease: Lease,
  ): Promise<void> {
    const name = randomUUID();
    const staged = join(at(STAGING), name);
    try {
      await mkdir(staged, { mode: 0o700 });
      await writeNewFile(join(staged, MANIFEST_FILE), files.manifest, 0o400);
      await writeNewFile(join(staged, ARTIFACT_FILE), files.artifact, 0o400);
      await syncDirectory(staged);
      // Reads the files back, so that what is promoted is known to be what was approved.
      await check({ ...pinOf(plugin), path: `${STAGING}/${name}` });
    } catch (error) {
      // The next change would do it too, but a full disk should not have to wait for one.
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const target = at(versionPath(plugin));
    const parent = join(target, '..');
    await ensureDirectory(join(parent, '..'));
    await ensureDirectory(parent);
    lease.assertHeld();
    // Only there if it is damaged: the sweep removed it otherwise.
    await rm(target, { recursive: true, force: true });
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
    // Refuses an unusable lockfile before anything is written.
    await load();
    for (const path of ['plugins', 'plugins/lock']) await ensureDirectory(at(path));
    const lease = await acquireLease(at('plugins/lock'), clock);
    try {
      let committed = await load();
      if (committed.bytes === undefined) {
        const bytes = serializeLockfile(NO_PLUGINS);
        await commit(bytes, committed, lease);
        committed = { ...committed, bytes };
      }
      for (const path of [ARTIFACTS, STAGING, 'plugins/recovery']) await ensureDirectory(at(path));
      lease.assertHeld();
      await sweep(committed.state);

      const next = await change(committed.state);
      if (next === undefined) return committed.state;
      const bytes = serializeLockfile(next.state);
      if (next.add !== undefined) await add(next.add, lease);
      await commit(bytes, committed, lease);

      const state = parseLockfile(bytes);
      try {
        lease.assertHeld();
        await sweep(state);
      } catch (error) {
        // The change has been made. The next one tries again.
        logger.warn('unused plugin files could not be removed yet', {
          reason: storeFailure(error).message,
        });
      }
      return state;
    } finally {
      await lease.release();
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

  return Object.freeze<PluginStore>({
    read: () => guarded(async () => (await load()).state),
    update,
    verify: (id, version) => guarded(() => check(pinOf({ id, ...version }))),
    recover: async () => {
      await update(() => undefined);
    },
    source: (plugins) => ({ directory: root, allow: plugins.map(pinOf) }),
    async close() {
      closed = true;
      await last;
    },
  });
}
