import { AsyncLocalStorage } from 'node:async_hooks';
import type * as fs from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { closeSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createFakeLogger } from '@trickstarr/provider-testing';
import {
  DEFAULT_PLUGIN_STORE,
  directoryProviderLoader,
  openFilesystemPluginStore,
  type PluginManagementError,
  type PluginManagementStatus,
  type PluginManager,
  type PluginState,
} from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataDirectory, installRequest } from '../support/plugin-store.js';

/**
 * Stops a process at any of its changes to the disk. Every call that changes something first asks
 * the process it belongs to. In a dead one that never settles, so the operation does not go on, clean
 * up or release its lock, just like that of a process that was killed. The kernel does the latter.
 */
interface Process {
  /** Whether the process is alive to make the change. Throws if the disk refuses it. */
  beforeWrite(name: string): boolean;
  /** Suspends the process before something it does with the disk. */
  suspend?(name: string): Promise<void> | undefined;
}
const disk = vi.hoisted(() => ({
  current: undefined as AsyncLocalStorage<Process> | undefined,
  handles: [] as { close(): Promise<void> }[],
  /** The descriptor that holds the lock of the last process, which the kernel closes when it dies. */
  lock: undefined as number | undefined,
}));
const isAlive = (name: string): boolean => disk.current?.getStore()?.beforeWrite(name) ?? true;

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  const gate = async (name: string): Promise<void> => {
    await disk.current?.getStore()?.suspend?.(name);
    if (!isAlive(name)) await new Promise(() => undefined);
  };
  const gated =
    <A extends unknown[], R>(name: string, work: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await gate(name);
      return work(...args);
    };
  return {
    ...original,
    readdir: async (...args: Parameters<typeof original.readdir>) => {
      await disk.current?.getStore()?.suspend?.('list');
      return original.readdir(...args);
    },
    rmdir: gated('rmdir', original.rmdir),
    mkdir: gated('mkdir', original.mkdir as (...args: unknown[]) => Promise<unknown>),
    rename: gated('rename', original.rename),
    rm: gated('rm', original.rm),
    open: async (path: string, flags: string | number, mode?: number) => {
      if (flags === 'wx') await gate('create');
      const handle = await original.open(path, flags, mode);
      if (disk.current?.getStore() !== undefined) disk.handles.push(handle);
      handle.sync = gated('sync', handle.sync.bind(handle));
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (data) => {
        const bytes = data as Uint8Array;
        await gate('write');
        await write(bytes.subarray(0, bytes.length / 2));
        // Dying here leaves half a file.
        await gate('write the rest');
        await write(bytes.subarray(bytes.length / 2));
      };
      return handle;
    },
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return {
    ...original,
    openSync: (...args: Parameters<typeof original.openSync>) => {
      const fd = original.openSync(...args);
      // The next one is that of the self-test, which is closed at once.
      disk.lock ??= fd;
      return fd;
    },
    renameSync: (from: string, to: string) => {
      // Cannot wait. The error ends the operation, whose cleanup then waits forever.
      if (!isAlive('commit')) throw new Error('this process is dead');
      original.renameSync(from, to);
    },
  };
});

// Dozens of transactions each, all of which wait for the disk.
const SLOW = 60_000;

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
});
afterEach(async () => {
  await Promise.all(disk.handles.splice(0).map((handle) => handle.close().catch(() => undefined)));
  data.remove();
});

const old = installRequest({ version: '1.0.0' });
const next = installRequest({ version: '1.1.0' });

const summary = ({ plugins }: PluginManagementStatus) =>
  plugins.map(({ id, enabled, desiredVersion, previousVersion, versions }) => ({
    id,
    enabled,
    desiredVersion,
    previousVersion,
    versions: versions.map(({ version }) => version),
  }));

interface Operation {
  readonly fresh?: boolean;
  readonly before?: (manager: PluginManager) => Promise<unknown>;
  readonly run: (manager: PluginManager) => Promise<PluginManagementStatus>;
}

const operations: Record<string, Operation> = {
  'the first installation': { fresh: true, run: (manager) => manager.install(old) },
  'an installation': { run: (manager) => manager.install(next) },
  'the selection of a version': {
    before: (manager) => manager.install(next),
    run: (manager) => manager.selectVersion('sample', '1.1.0'),
  },
  'a rollback': {
    before: async (manager) => {
      await manager.install(next);
      await manager.selectVersion('sample', '1.1.0');
    },
    run: (manager) => manager.rollback('sample', '1.0.0'),
  },
  disabling: { run: (manager) => manager.disable('sample') },
  'the removal of a version': {
    before: (manager) => manager.install(next),
    run: (manager) => manager.removeVersion('sample', '1.1.0'),
  },
  'the removal of a plugin': { run: (manager) => manager.remove('sample') },
};

/** Prepares the store once, and gives every attempt a copy of it. */
async function startingFrom({ fresh = false, before }: Operation) {
  if (!fresh) {
    const { manager } = await data.open();
    await manager.install(old);
    await manager.enable('sample');
    await before?.(manager);
  }
  const { manager } = await data.open();
  const original = summary(await manager.status());
  const template = data;
  return {
    original,
    /** Replaces `data`. */
    reset() {
      if (data !== template) data.remove();
      data = dataDirectory();
      cpSync(template.root, data.root, { recursive: true, preserveTimestamps: true });
    },
    dispose() {
      template.remove();
    },
  };
}

/** Starts a process whose lock can be freed without its help. */
async function openMortal() {
  await (await data.open()).store.close();
  disk.lock = undefined;
  return data.open();
}

/** Runs until the write with the given number and returns whether it was reached. */
async function dieBefore(
  run: (
    manager: PluginManager,
    store: Awaited<ReturnType<typeof openFilesystemPluginStore>>,
  ) => Promise<unknown>,
  at: number,
) {
  const { manager, store } = await openMortal();
  const seen: string[] = [];
  let dead = false;
  let die: (value: 'died') => void;
  const died = new Promise<'died'>((resolve) => {
    die = resolve;
  });
  const beforeWrite = (name: string): boolean => {
    dead ||= seen.length === at;
    if (dead) die('died');
    else seen.push(name);
    return !dead;
  };
  disk.current ??= new AsyncLocalStorage<Process>();
  const finished = disk.current.run({ beforeWrite }, () => run(manager, store));
  const outcome = await Promise.race([finished.then(() => 'finished' as const), died]);
  if (outcome === 'died') {
    data.abandon();
    closeSync(disk.lock ?? -1);
  }
  return { outcome, seen };
}

/** Everything that must hold after a crash at any point. Returns the committed state. */
async function inspectAfterCrash(): Promise<ReturnType<typeof summary>> {
  const { store, manager } = await data.open();
  const state = await store.read();
  // Everything the lockfile refers to is complete, and what is enabled can be loaded.
  for (const plugin of state.plugins) {
    for (const version of plugin.versions) await store.verify(plugin.id, version);
  }
  const loader = directoryProviderLoader(store.activate(state));
  await expect(loader.discover()).resolves.toHaveLength(
    state.plugins.filter(({ enabled }) => enabled).length,
  );

  await store.recover();
  await expect(store.read()).resolves.toEqual(state);
  const versions = state.plugins.flatMap(({ id, versions: all }) =>
    all.map(
      ({ version, generation, artifactSha256 }) =>
        `plugins/artifacts/${id}/${version}/${String(generation)}-${artifactSha256}`,
    ),
  );
  const expected = [
    'plugins.lock.json',
    ...versions.flatMap((path) => [`${path}/manifest.json`, `${path}/plugin.mjs`]),
  ];
  const leftovers = data.files().filter((path) => !expected.includes(path));
  // At most the copy of the lockfile.
  expect(['', 'plugins/recovery/plugins.lock.json']).toContain(leftovers.join());
  return summary(await manager.status());
}

describe.each(Object.entries(operations))('a crash during %s', (_name, operation) => {
  const { run } = operation;

  it(
    'leaves the old or the new state, whichever write it happens before',
    { timeout: SLOW },
    async () => {
      const start = await startingFrom(operation);
      let after: unknown;
      for (let at = 0; ; at += 1) {
        start.reset();
        const { outcome, seen } = await dieBefore(run, at);
        if (outcome === 'finished') {
          // Every write has had its turn.
          expect(at).toBeGreaterThan(10);
          break;
        }
        const found = await inspectAfterCrash();
        const context = `before write ${String(at)}, after ${seen.slice(-3).join(', ')}`;

        // The state is the old one until the last commit, and the new one from then on.
        if (after !== undefined || JSON.stringify(found) !== JSON.stringify(start.original)) {
          after ??= found;
          expect(found, context).toEqual(after);
          expect(seen, context).toContain('commit');
        } else {
          // The same request succeeds afterwards.
          const { manager } = await data.open();
          expect(summary(await run(manager)), context).not.toEqual(start.original);
        }
      }
      expect(after).toBeDefined();
      start.dispose();
    },
  );
});

describe('a crash during a repair', () => {
  it('leaves a copy of the lockfile that leads to intact files', { timeout: SLOW }, async () => {
    const start = await startingFrom({
      run: (manager) => manager.install(old),
      before: () => {
        const damaged = data.files().filter((path) => path.endsWith('.mjs'));
        for (const path of damaged) rmSync(join(data.root, path));
        return Promise.resolve();
      },
    });
    const generationIn = ({ plugins }: PluginState) => plugins[0]?.versions[0]?.generation ?? 0;
    const { store: untouched } = await data.open();
    const damaged = generationIn(await untouched.read());
    let onlyInCopy = 0;
    for (let at = 0; ; at += 1) {
      start.reset();
      const { outcome, seen } = await dieBefore((manager) => manager.install(old), at);
      if (outcome === 'finished') break;
      const { store } = await data.open();
      await store.recover();
      const isCommitted = generationIn(await store.read()) !== damaged;

      cpSync(join(data.root, 'plugins/recovery/plugins.lock.json'), data.lockfile);
      const copy = await store.read();
      if (generationIn(copy) === damaged) {
        expect(isCommitted).toBe(false);
        continue;
      }
      if (!isCommitted) onlyInCopy += 1;
      // What a start does with the copy.
      await store.recover();
      for (const version of copy.plugins[0]?.versions ?? []) {
        const context = `before write ${String(at)}, after ${seen.slice(-3).join(', ')}`;
        await expect(store.verify('sample', version), context).resolves.toBeUndefined();
      }
    }
    expect(onlyInCopy).toBeGreaterThan(0);
    start.dispose();
  });
});

/** Runs with a disk that refuses the write with the given number. */
async function failAt(
  run: (manager: PluginManager, store: Store) => Promise<unknown>,
  at: number,
  code: string,
) {
  const { manager, store, logger } = await data.open();
  let writes = 0;
  const beforeWrite = (): boolean => {
    if (writes++ !== at) return true;
    throw Object.assign(new Error(`${code}: no luck, write '${data.root}'`), {
      code,
      syscall: 'write',
    });
  };
  disk.current ??= new AsyncLocalStorage<Process>();
  const error: unknown = await disk.current
    .run({ beforeWrite }, () => run(manager, store))
    .then(
      () => undefined,
      (reason: unknown) => reason,
    );
  return { error, logger, reached: writes > at };
}

describe.each(Object.entries(operations))('a disk error during %s', (name, operation) => {
  const { run } = operation;

  it('is reported as such and changes nothing by halves', { timeout: SLOW }, async () => {
    // One operation is enough to tell the two apart.
    const [code, reason] =
      name === 'an installation' ? ['ENOSPC', 'DISK_FULL'] : ['EIO', 'STORE_UNAVAILABLE'];
    const start = await startingFrom(operation);
    let failures = 0;
    for (let at = 0; ; at += 1) {
      start.reset();
      const { error, logger, reached } = await failAt(run, at, code);
      if (!reached) break;
      expect(JSON.stringify([logger.entries, String(error)])).not.toContain(data.root);
      const found = await inspectAfterCrash();
      if (error === undefined) {
        // Only what is done around the change may fail without a consequence.
        expect(found).not.toEqual(start.original);
      } else {
        failures += 1;
        // Once the change is visible, the error must say that the outcome has to be checked.
        const made = JSON.stringify(found) !== JSON.stringify(start.original);
        expect(error).toMatchObject({
          code: 'PLUGIN_MANAGEMENT_FAILED',
          reason: made ? 'STORE_UNAVAILABLE' : reason,
        });
      }
      if (JSON.stringify(found) === JSON.stringify(start.original)) {
        const { manager } = await data.open();
        expect(summary(await run(manager))).not.toEqual(start.original);
      }
    }
    expect(failures).toBeGreaterThan(10);
    start.dispose();
  });
});

let processes: Process;
describe.each(['an installation', 'the removal of a version'])(
  'a process that is suspended during %s',
  (name) => {
    it('cannot be replaced, and finishes its change', { timeout: SLOW }, async () => {
      const operation = operations[name];
      if (operation === undefined) throw new Error('no such operation');
      const { run } = operation;
      const start = await startingFrom(operation);
      let suspended = 0;
      for (let at = 0; ; at += 1) {
        start.reset();
        let seen = 0;
        let where = '';
        let resume = (): void => undefined;
        const reached = new Promise<'reached'>((resolve) => {
          processes = {
            beforeWrite: () => true,
            suspend(what) {
              if (seen++ !== at) return undefined;
              where = `${String(at)}, ${what}`;
              resolve('reached');
              return new Promise<void>((go) => {
                resume = go;
              });
            },
          };
        });
        const slow = await data.open();
        disk.current ??= new AsyncLocalStorage<Process>();
        const finished = disk.current.run(processes, () => run(slow.manager));
        if ((await Promise.race([reached, finished])) !== 'reached') break;
        suspended += 1;

        // However long it takes: who comes later is refused before it has touched anything.
        data.clock.advance(3_600_000);
        const files = data.files();
        const successor = openFilesystemPluginStore({
          directory: data.root,
          logger: createFakeLogger(),
        });
        await expect(successor, where).rejects.toMatchObject({ reason: 'STORE_BUSY' });
        expect(data.files(), where).toEqual(files);

        resume();
        const state = summary(await finished);
        expect(state, where).not.toEqual(start.original);
        await expect(inspectAfterCrash(), where).resolves.toEqual(state);
      }
      expect(suspended).toBeGreaterThan(20);
      start.dispose();
    });
  },
);

describe('a crash while the store is being created', () => {
  it('does not make the next start believe that something is missing', async () => {
    await dieBefore((manager) => manager.install(old), 6);
    const { manager } = await data.open();
    await expect(manager.status()).resolves.toMatchObject({ plugins: [] });
    await manager.install(old);
    expect(readFileSync(join(data.root, 'plugins.lock.json'), 'utf8')).toContain('"sample"');
  });
});

type Store = Awaited<ReturnType<typeof openFilesystemPluginStore>>;

/** Restores the backup of another store, which has two versions of a plugin. */
async function restoration() {
  const other = dataDirectory();
  let bytes: Buffer;
  try {
    const { manager, store } = await other.open();
    await manager.install(installRequest({ id: 'restored' }));
    await manager.install(installRequest({ id: 'restored', version: '2.0.0' }));
    await manager.enable('restored');
    const backup = await store.backup();
    const chunks: Buffer[] = [];
    for await (const chunk of backup.bytes as AsyncIterable<Buffer>) chunks.push(chunk);
    bytes = Buffer.concat(chunks);
    await store.close();
  } finally {
    other.remove();
  }
  return async (_manager: PluginManager, store: Store) => {
    const input = Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]);
    await store.restore(
      input as AsyncIterable<Buffer>,
      DEFAULT_PLUGIN_STORE,
      () => Promise.resolve(),
      new AbortController().signal,
    );
    return store.read();
  };
}

describe.each([false, true])('a disk error during restore into a store (empty: %s)', (fresh) => {
  it('leaves none of the restored files unless committed', { timeout: SLOW }, async () => {
    const run = await restoration();
    const start = await startingFrom({ fresh, run: (manager) => manager.status() });
    try {
      const pluginFiles = () => data.files().filter((path) => /artifacts|staging/.test(path));
      const before = pluginFiles();
      let withdrawn = 0;
      let kept = 0;
      for (let at = 0; ; at += 1) {
        start.reset();
        const { error, reached } = await failAt(run, at, 'ENOSPC');
        if (!reached) break;
        const committed =
          existsSync(data.lockfile) && readFileSync(data.lockfile, 'utf8').includes('restored');
        if (committed) {
          // What the lockfile refers to must stay, whatever was reported.
          kept += 1;
        } else {
          // The latter if the first lockfile of an empty store may not last.
          const reasons = fresh ? ['DISK_FULL', 'STORE_UNAVAILABLE'] : ['DISK_FULL'];
          expect(reasons, String(at)).toContain((error as PluginManagementError).reason);
          // At once, not after a recovery.
          expect(pluginFiles(), String(at)).toEqual(before);
          withdrawn += 1;
        }
        const found = await inspectAfterCrash();
        expect(found.some(({ id }) => id === 'restored')).toBe(committed);
        const { manager, store } = await data.open();
        expect((await run(manager, store)).plugins).toMatchObject([{ id: 'restored' }]);
      }
      expect(withdrawn).toBeGreaterThan(10);
      expect(kept).toBeGreaterThan(0);
    } finally {
      start.dispose();
    }
  });

  it('keeps the files if it cannot tell what is committed', async () => {
    const run = await restoration();
    const { manager, store, logger } = await data.open();
    if (!fresh) await manager.install(old);
    disk.current ??= new AsyncLocalStorage<Process>();
    const beforeWrite = (name: string): boolean => {
      // Something else takes the place of the lockfile, after the packages have been promoted.
      if (name === 'commit' && data.files().some((path) => path.includes('artifacts/restored'))) {
        rmSync(data.lockfile, { force: true });
        mkdirSync(data.lockfile);
      }
      return true;
    };
    await expect(disk.current.run({ beforeWrite }, () => run(manager, store))).rejects.toThrow();
    expect(data.files().some((path) => path.includes('artifacts/restored'))).toBe(true);
    expect(JSON.stringify(logger.entries)).toContain('files of a failed restore');
    expect(JSON.stringify(logger.entries)).not.toContain(data.root);
  });
});

describe.each([false, true])('a crash during restore into a store (empty: %s)', (fresh) => {
  it('leaves a usable whole state, and can be retried', { timeout: SLOW }, async () => {
    const run = await restoration();
    const start = await startingFrom({ fresh, run: (manager) => manager.status() });
    try {
      let committed = 0;
      let beforeCommit = 0;
      for (let at = 0; ; at += 1) {
        start.reset();
        const { outcome, seen } = await dieBefore(run, at);
        const after = await inspectAfterCrash();
        const restored = after.some(({ id }) => id === 'restored');
        if (outcome === 'finished') {
          expect(restored).toBe(true);
          break;
        }
        if (restored) {
          committed += 1;
          expect(after).toMatchObject([
            { id: 'restored', enabled: true, versions: ['1.0.0', '2.0.0'] },
          ]);
        } else {
          expect(after).toEqual(start.original);
          if (seen.includes('rename')) beforeCommit += 1;
        }
      }
      expect(beforeCommit).toBeGreaterThan(0);
      expect(committed).toBeGreaterThan(0);
    } finally {
      start.dispose();
    }
  });
});

describe('a crash during schema migration', () => {
  it(
    'keeps a complete lockfile at every write and retains the exact previous version',
    { timeout: SLOW },
    async () => {
      const start = await startingFrom({ run: (manager) => manager.status() });
      const original = readFileSync(data.lockfile);
      try {
        let committed = 0;
        for (let at = 0; ; at += 1) {
          start.reset();
          const { outcome } = await dieBefore(
            (_manager, store) => store.migrate(() => Promise.resolve()),
            at,
          );
          const upgraded = !readFileSync(data.lockfile).equals(original);
          expect(await inspectAfterCrash()).toEqual(start.original);
          if (upgraded) {
            expect(data.state()).toMatchObject({
              schemaVersion: 2,
              mode: 'managed',
              artifactLayout: 'versioned-digests',
            });
            expect(readFileSync(join(data.root, 'plugins/recovery/plugins.lock.json'))).toEqual(
              original,
            );
            committed += 1;
          }
          if (outcome === 'finished') break;
        }
        expect(committed).toBeGreaterThan(1);
      } finally {
        start.dispose();
      }
    },
  );
});
