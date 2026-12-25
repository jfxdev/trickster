import { AsyncLocalStorage } from 'node:async_hooks';
import type * as fs from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeClock, FAKE_EPOCH } from '@trickster/provider-testing';
import {
  directoryProviderLoader,
  type PluginManagementStatus,
  type PluginManager,
} from '@trickster/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activationOf } from '../../src/application/plugins/state.js';
import { dataDirectory, installRequest } from '../support/plugin-store.js';

/**
 * Stops a process at any of its changes to the disk. Every call that changes something first asks
 * the process it belongs to. In a dead one that never settles, so the operation does not go on, clean
 * up or release its lock, just like that of a process that was killed.
 */
interface Process {
  /** Whether the process is alive to make the change. Throws if the disk refuses it. */
  beforeWrite(name: string): boolean;
}
const disk = vi.hoisted(() => ({
  current: undefined as AsyncLocalStorage<Process> | undefined,
  handles: [] as { close(): Promise<void> }[],
}));
const isAlive = (name: string): boolean => disk.current?.getStore()?.beforeWrite(name) ?? true;

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  const gate = async (name: string): Promise<void> => {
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
    mkdir: gated('mkdir', original.mkdir as (...args: unknown[]) => Promise<unknown>),
    rename: gated('rename', original.rename),
    rm: gated('rm', original.rm),
    utimes: gated('utimes', original.utimes),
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

/** Runs until the write with the given number and returns whether it was reached. */
async function dieBefore(run: (manager: PluginManager) => Promise<unknown>, at: number) {
  // Its own clock, which stands still, so that a dead process renews nothing.
  const { manager } = await data.open({ clock: createFakeClock(data.clock.now()) });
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
  const finished = disk.current.run({ beforeWrite }, () => run(manager));
  const outcome = await Promise.race([finished.then(() => 'finished' as const), died]);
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
  const loader = directoryProviderLoader(store.source(activationOf(state)));
  await expect(loader.discover()).resolves.toHaveLength(
    state.plugins.filter(({ enabled }) => enabled).length,
  );

  // Another process has to wait until the dead one's lease has expired, and then recovers.
  data.clock.advance(15_000);
  await store.recover();
  await expect(store.read()).resolves.toEqual(state);
  const versions = state.plugins.flatMap(({ id, versions: all }) =>
    all.map(
      ({ version, artifactSha256 }) => `plugins/artifacts/${id}/${version}/${artifactSha256}`,
    ),
  );
  const expected = [
    'plugins.lock.json',
    ...versions.flatMap((path) => [`${path}/manifest.json`, `${path}/plugin.mjs`]),
  ];
  const leftovers = data.files().filter((path) => !expected.includes(path));
  // At most one copy of the lockfile, and files with fixed names that the next change replaces.
  for (const path of leftovers) {
    expect(path).toMatch(
      /^(plugins\/recovery\/)?\.plugins\.lock\.json\.tmp$|^plugins\/recovery\/plugins\.lock\.json$/,
    );
  }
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

/** Runs with a disk that refuses the write with the given number. */
async function failAt(run: (manager: PluginManager) => Promise<unknown>, at: number, code: string) {
  const { manager, logger } = await data.open();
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
    .run({ beforeWrite }, () => run(manager))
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
        expect(error).toMatchObject({ code: 'PLUGIN_MANAGEMENT_FAILED', reason });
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

describe('a crash while the store is being created', () => {
  it('does not make the next start believe that something is missing', async () => {
    await dieBefore((manager) => manager.install(old), 6);
    const { manager } = await data.open({ clock: createFakeClock(FAKE_EPOCH + 60_000) });
    await expect(manager.status()).resolves.toMatchObject({ plugins: [] });
    await manager.install(old);
    expect(readFileSync(join(data.root, 'plugins.lock.json'), 'utf8')).toContain('"sample"');
  });
});
