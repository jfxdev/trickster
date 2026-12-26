import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseRef } from '@trickstarr/sdk';
import {
  createPluginManager,
  DEFAULT_PLUGIN_STORE,
  DRAIN_GRACE_MS,
  PluginManagementError,
  type ActivePlugin,
  type PluginLifecycleState,
  type PluginManagementStatus,
  type PluginManager,
  type PluginState,
} from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import { hang } from '../../../../tests/support/fake-executor.js';
import {
  dataDirectory,
  executed,
  forgetRuns,
  installRequest,
  pluginPackage,
  reasonOf,
} from '../support/plugin-store.js';

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(() => {
  vi.useRealTimers();
  // Managing plugins never runs one.
  expect(executed()).toEqual([]);
  data.remove();
});

const v = (version: string) => installRequest({ version });
const SAMPLE = { id: 'sample', version: '1.0.0' };
const running = (version = '1.0.0'): ActivePlugin => ({
  id: 'sample',
  version,
  ...pluginPackage({ version }).digests,
});
const never = () => new AbortController().signal;

const stateOf = ({ plugins, removed }: PluginManagementStatus): string =>
  plugins[0]?.state ?? (removed[0] === undefined ? 'absent' : `removed ${removed[0].state}`);

/** A server that was started with 1.0.0 enabled, and has 1.1.0 in its store. */
async function serving(options: Parameters<typeof data.open>[0] = {}) {
  const { manager: setup } = await data.open();
  await setup.install(v('1.0.0'));
  await setup.install(v('1.1.0'));
  await setup.enable('sample');
  return data.open({ active: [running()], ...options });
}

/** What the next start would run. */
async function restart() {
  const { store } = await data.open();
  const [plugin] = (await store.read()).plugins;
  const version = plugin?.enabled === true ? plugin.desiredVersion : undefined;
  return data.open({ active: version === undefined ? [] : [running(version)] });
}

describe('states', () => {
  type Command = (manager: PluginManager) => Promise<PluginManagementStatus>;
  const enable: Command = (manager) => manager.enable('sample');
  const disable: Command = (manager) => manager.disable('sample');
  const remove: Command = (manager) => manager.remove('sample');
  const select =
    (version: string): Command =>
    (manager) =>
      manager.selectVersion('sample', version);
  const back =
    (version: string): Command =>
    (manager) =>
      manager.rollback('sample', version);
  const install: Command = (manager) => manager.install(v('1.0.0'));

  type Step = readonly [Command, PluginLifecycleState | `removed ${'draining' | 'stopped'}`];
  it.each<[string, readonly Step[], string]>([
    ['enabling again', [[enable, 'active']], 'active'],
    [
      'an update',
      [
        [select('1.1.0'), 'version-pending'],
        [enable, 'version-pending'],
      ],
      'active',
    ],
    [
      'an update that is taken back',
      [
        [select('1.1.0'), 'version-pending'],
        [back('1.0.0'), 'active'],
      ],
      'active',
    ],
    ['disabling', [[disable, 'stopped']], 'disabled'],
    [
      'an update of a disabled plugin',
      [
        [disable, 'stopped'],
        [select('1.1.0'), 'stopped'],
        [enable, 'activation-pending'],
      ],
      'active',
    ],
    [
      'enabling after disabling',
      [
        [disable, 'stopped'],
        [enable, 'activation-pending'],
        [disable, 'stopped'],
      ],
      'disabled',
    ],
    [
      'disabling with an update pending',
      [
        [select('1.1.0'), 'version-pending'],
        [disable, 'stopped'],
      ],
      'disabled',
    ],
    ['removing', [[remove, 'removed stopped']], 'absent'],
    [
      'installing after removing',
      [
        [remove, 'removed stopped'],
        [install, 'stopped'],
        [enable, 'activation-pending'],
      ],
      'active',
    ],
  ])('follow %s, and a restart settles them', async (_name, steps, settled) => {
    const { manager } = await serving();
    expect(stateOf(await manager.status())).toBe('active');
    for (const [command, expected] of steps) {
      const status = await command(manager);
      expect(stateOf(status)).toBe(expected);
      const pending = expected !== 'active';
      expect(status.restartRequired).toBe(pending);
      if (status.plugins[0] !== undefined) {
        expect(status.plugins[0].pendingActivation).toBe(pending);
      }
      await expect(manager.status()).resolves.toEqual(status);
    }
    const { manager: next } = await restart();
    const status = await next.status();
    expect(stateOf(status)).toBe(settled);
    expect(status.restartRequired).toBe(false);
  });

  it('do not need a restart for a plugin that never ran', async () => {
    const { manager } = await data.open();
    expect(stateOf(await install(manager))).toBe('disabled');
    expect(stateOf(await enable(manager))).toBe('activation-pending');
    expect(stateOf(await disable(manager))).toBe('disabled');
    const status = await remove(manager);
    expect(status).toEqual({ plugins: [], removed: [], restartRequired: false });
  });

  it('say so if the plugin that should run is unknown to the executor', async () => {
    const { store, runtime, logger } = await serving();
    const manager = createPluginManager({
      store,
      active: [running()],
      runtime: { ...runtime, providers: () => [] },
      limits: DEFAULT_PLUGIN_STORE,
      hasher: contentHasher,
      clock: data.clock,
      logger,
    });
    expect(stateOf(await manager.status())).toBe('activation-pending');
    expect(stateOf(await manager.remove('sample'))).toBe('removed stopped');
  });
});

describe('updating', () => {
  it('leaves the running version in service', async () => {
    const { manager, calls } = await serving();
    await expect(manager.selectVersion('sample', '1.1.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.1.0', previousVersion: '1.0.0', active: running() }],
    });
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
  });

  it('is bound to the approved content, if there is an approval', async () => {
    const { manager } = await serving();
    const before = data.state();
    const { digests } = pluginPackage({ version: '1.1.0' });
    const select = (approval: unknown) =>
      manager.selectVersion('sample', '1.1.0', approval as { trusted: true });
    await expect(reasonOf(select({ trusted: false }))).resolves.toBe('NOT_APPROVED');
    const other = { ...digests, artifactSha256: '0'.repeat(64) };
    await expect(reasonOf(select({ trusted: true, expected: other }))).resolves.toBe(
      'DIGEST_MISMATCH',
    );
    expect(data.state()).toEqual(before);
    await expect(select({ trusted: true, expected: digests })).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.1.0' }],
    });
  });
});

describe('rolling back', () => {
  const updated = async () => {
    const { manager } = await serving();
    await manager.selectVersion('sample', '1.1.0');
    return restart();
  };

  it('returns to the version that ran before, and forgets the one it leaves', async () => {
    const { manager, logger } = await updated();
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [{ state: 'active', desiredVersion: '1.1.0', previousVersion: '1.0.0' }],
    });
    const status = await manager.rollback('sample', '1.0.0');
    expect(status).toMatchObject({
      restartRequired: true,
      plugins: [
        {
          state: 'version-pending',
          desiredVersion: '1.0.0',
          previousVersion: null,
          active: { version: '1.1.0' },
          versions: [{ version: '1.0.0' }, { version: '1.1.0' }],
        },
      ],
    });
    expect(logger.entries.map(({ message }) => message)).toEqual(['plugin rolled back']);

    // A request that is sent twice does not go forward again.
    await expect(manager.rollback('sample', '1.0.0')).resolves.toEqual(status);
    expect(logger.entries).toHaveLength(1);
    await expect(reasonOf(manager.rollback('sample', '1.1.0'))).resolves.toBe(
      'ROLLBACK_UNAVAILABLE',
    );

    // The version that did not work is kept while it runs.
    await expect(reasonOf(manager.removeVersion('sample', '1.1.0'))).resolves.toBe(
      'VERSION_IN_USE',
    );
    const { manager: next } = await restart();
    expect(stateOf(await next.status())).toBe('active');
    await expect(next.removeVersion('sample', '1.1.0')).resolves.toMatchObject({
      plugins: [{ versions: [{ version: '1.0.0' }] }],
    });
  });

  it('needs the version to go back to', async () => {
    const { manager } = await serving();
    for (const version of ['1.1.0', '9.0.0', '../secret-value']) {
      const attempt = manager.rollback('sample', version);
      await expect(reasonOf(attempt)).resolves.toBe('ROLLBACK_UNAVAILABLE');
      await expect(attempt).rejects.not.toThrow('secret-value');
    }
    await expect(reasonOf(manager.rollback('other', '1.0.0'))).resolves.toBe('UNKNOWN_PLUGIN');
  });

  it('goes back to nothing but the version that is remembered', async () => {
    const { manager } = await updated();
    await manager.install(v('1.0.5'));
    const before = data.state();
    await expect(reasonOf(manager.rollback('sample', '1.0.5'))).resolves.toBe(
      'ROLLBACK_UNAVAILABLE',
    );
    expect(data.state()).toEqual(before);
  });

  it('changes nothing if that version is damaged or does not fit this server', async () => {
    const { manager } = await updated();
    const before = data.state();
    const directory = join(data.root, 'plugins/artifacts/sample/1.0.0');
    const [stored = ''] = readdirSync(directory);
    const file = join(directory, stored, 'plugin.mjs');
    rmSync(file);
    writeFileSync(file, 'something else');
    await expect(reasonOf(manager.rollback('sample', '1.0.0'))).resolves.toBe('ARTIFACT_INVALID');
    expect(data.state()).toEqual(before);
    expect(stateOf(await manager.status())).toBe('active');

    const { manager: upgraded } = await data.open({ sdkVersion: '0.9.0' });
    await expect(reasonOf(upgraded.rollback('sample', '1.0.0'))).resolves.toBe('SDK_INCOMPATIBLE');
    expect(data.state()).toEqual(before);
  });

  it('works without anything running, as after a start that failed', async () => {
    await updated();
    const { manager } = await data.open({ active: [] });
    expect(stateOf(await manager.status())).toBe('activation-pending');
    await expect(manager.rollback('sample', '1.0.0')).resolves.toMatchObject({
      plugins: [{ enabled: true, state: 'activation-pending', desiredVersion: '1.0.0' }],
    });
    const { manager: next } = await restart();
    await expect(next.status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'active', active: { version: '1.0.0' } }],
    });
  });
});

describe('leaving service', () => {
  it.each<[string, (manager: PluginManager) => Promise<PluginManagementStatus>]>([
    ['disabled', (manager) => manager.disable('sample')],
    ['removed', (manager) => manager.remove('sample')],
  ])('refuses calls once it is %s, and lets the running ones finish', async (_name, retire) => {
    let finish = (): void => undefined;
    const health = () =>
      new Promise((resolve) => {
        finish = () => {
          resolve({ status: 'healthy', checkedAt: Date.now() });
        };
      });
    const { manager, calls, executor, logger } = await serving({ behavior: { health } });
    const call = calls.health(SAMPLE, never());
    await vi.waitFor(() => {
      expect(executor.calls).toHaveLength(1);
    });

    // Does not wait for the call.
    const status = await retire(manager);
    expect([...status.plugins, ...status.removed]).toMatchObject([
      { state: 'draining', activeCalls: 1 },
    ]);
    for (const refused of [
      await calls.health(SAMPLE, never()),
      await calls.resolve(SAMPLE, releaseRef('sample:1'), never()),
    ]) {
      expect(refused).toMatchObject({ ok: false, error: { code: 'PROVIDER_STOPPED' } });
    }
    expect(executor.calls).toHaveLength(1);

    finish();
    expect((await call).ok).toBe(true);
    await vi.waitFor(() => {
      expect(logger.entries.at(-1)).toMatchObject({
        message: 'plugin stopped',
        fields: { pluginId: 'sample', version: '1.0.0' },
      });
    });
    const after = await manager.status();
    expect([...after.plugins, ...after.removed]).toMatchObject([
      { state: 'stopped', activeCalls: 0 },
    ]);
  });

  it('stays draining if it is enabled again meanwhile, and ends calls that take too long', async () => {
    const { manager, calls } = await serving({ behavior: { health: hang } });
    const call = calls.health(SAMPLE, never());
    await vi.waitFor(() => {
      expect(calls.providers()[0]?.active).toBe(1);
    });
    const real = globalThis.setTimeout;
    // The time is over when the test says so, however long the changes take to reach the disk.
    const graces: (() => void)[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((work: () => void, ms?: number) => {
      if (ms !== DRAIN_GRACE_MS) return real(work, ms);
      graces.push(work);
      return real(() => undefined, 0);
    });
    await manager.disable('sample');
    await expect(manager.enable('sample')).resolves.toMatchObject({
      plugins: [{ enabled: true, state: 'draining' }],
    });
    // Repeating it does not give the call more time.
    await manager.disable('sample');
    await manager.enable('sample');
    vi.restoreAllMocks();
    expect(graces).toHaveLength(1);
    graces[0]?.();
    await expect(call).resolves.toMatchObject({ error: { code: 'PROVIDER_STOPPED' } });
    expect(stateOf(await manager.status())).toBe('activation-pending');
  });

  it('leaves the other plugins alone', async () => {
    const { manager: setup } = await data.open();
    for (const id of ['other', 'sample']) {
      await setup.install(installRequest({ id }));
      await setup.enable(id);
    }
    const other = { id: 'other', version: '1.0.0', ...pluginPackage({ id: 'other' }).digests };
    const { manager, calls } = await data.open({ active: [other, running()] });
    await expect(manager.disable('sample')).resolves.toMatchObject({
      plugins: [
        { id: 'other', state: 'active' },
        { id: 'sample', state: 'stopped' },
      ],
    });
    expect((await calls.health(other, never())).ok).toBe(true);
  });
});

describe('a change that fails', () => {
  const failing = async (before: boolean, reason: 'DISK_FULL' | 'STORE_UNAVAILABLE') => {
    const opened = await serving();
    const { store, calls, runtime, logger } = opened;
    const manager = createPluginManager({
      store: {
        ...store,
        update: async (change) => {
          if (!before) await store.update(change);
          throw new PluginManagementError(reason, 'injected');
        },
      },
      active: [running()],
      runtime,
      limits: DEFAULT_PLUGIN_STORE,
      hasher: contentHasher,
      clock: data.clock,
      logger,
    });
    await expect(reasonOf(manager.disable('sample'))).resolves.toBe(reason);
    return { manager, calls };
  };

  it.each(['DISK_FULL', 'STORE_UNAVAILABLE'] as const)(
    'leaves the plugin in service if it was not stored: %s',
    async (reason) => {
      const { manager, calls } = await failing(true, reason);
      expect(stateOf(await manager.status())).toBe('active');
      expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    },
  );

  it('takes effect if it was stored in spite of the error', async () => {
    const { manager } = await failing(false, 'STORE_UNAVAILABLE');
    expect(stateOf(await manager.status())).toBe('stopped');
  });

  /** The first change is stored, but reported as failed, and the first read after it is up to the test. */
  const uncertain = async (
    firstRead: (read: () => Promise<PluginState>) => Promise<PluginState>,
  ) => {
    const { store, calls, runtime, logger } = await serving();
    let changes = 0;
    let reads = 0;
    const manager = createPluginManager({
      store: {
        ...store,
        update: async (change) => {
          changes += 1;
          const first = changes === 1;
          const state = await store.update(change);
          if (first) throw new PluginManagementError('STORE_UNAVAILABLE', 'injected');
          return state;
        },
        read: () => {
          reads += 1;
          return reads === 1 ? firstRead(() => store.read()) : store.read();
        },
      },
      active: [running()],
      runtime,
      limits: DEFAULT_PLUGIN_STORE,
      hasher: contentHasher,
      clock: data.clock,
      logger,
    });
    return { manager, runtime, serves: async () => (await calls.health(SAMPLE, never())).ok };
  };
  const unreadable = () =>
    Promise.reject(new PluginManagementError('STORE_UNAVAILABLE', 'injected'));

  it.each(['disable', 'remove'] as const)(
    'takes effect with the next status if nothing could be read: %s',
    async (command) => {
      const { manager, serves } = await uncertain(unreadable);
      await expect(reasonOf(manager[command]('sample'))).resolves.toBe('STORE_UNAVAILABLE');
      // Nobody knows yet whether it was stored.
      expect(await serves()).toBe(true);
      expect(stateOf(await manager.status())).toMatch(/stopped$/);
      expect(await serves()).toBe(false);
    },
  );

  it('takes effect with the next change if nothing could be read', async () => {
    const { manager, serves } = await uncertain(unreadable);
    await expect(reasonOf(manager.disable('sample'))).resolves.toBe('STORE_UNAVAILABLE');
    expect(stateOf(await manager.enable('sample'))).toBe('activation-pending');
    expect(await serves()).toBe(false);
  });

  it('takes effect before a change that waits behind it, even if only that can be read', async () => {
    let release = (): void => undefined;
    const enabled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, runtime, serves } = await uncertain(async (read) => {
      await enabled;
      return read();
    });
    const disabling = reasonOf(manager.disable('sample'));
    const { plugins } = await manager.enable('sample');
    expect(plugins).toMatchObject([{ enabled: true, state: 'activation-pending' }]);
    expect(runtime.providers()).toMatchObject([{ lifecycle: 'stopped' }]);
    release();
    await expect(disabling).resolves.toBe('STORE_UNAVAILABLE');
    expect(await serves()).toBe(false);
  });

  it('keeps its error if the state cannot be read either', async () => {
    const { manager, store, calls } = await serving();
    writeFileSync(data.lockfile, 'broken');
    await expect(reasonOf(manager.disable('sample'))).resolves.toBe('LOCKFILE_INVALID');
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    await store.close();
  });
});

describe('concurrent commands', () => {
  it('are made one after the other, and none is lost', async () => {
    const { manager } = await serving();
    const outcomes = await Promise.allSettled([
      manager.install(v('1.2.0')),
      manager.selectVersion('sample', '1.2.0'),
      manager.install(installRequest({ id: 'other' })),
      manager.enable('other'),
      manager.rollback('sample', '1.0.0'),
      manager.removeVersion('sample', '1.1.0'),
      manager.rollback('sample', '1.2.0'),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual([
      ...Array.from({ length: 6 }, () => 'fulfilled'),
      'rejected',
    ]);
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [
        { id: 'other', state: 'activation-pending' },
        {
          id: 'sample',
          state: 'active',
          desiredVersion: '1.0.0',
          versions: [{ version: '1.0.0' }, { version: '1.2.0' }],
        },
      ],
    });
  });

  it('agree with what serves, whatever their order', async () => {
    const { manager, calls } = await serving();
    await Promise.all([
      manager.disable('sample'),
      manager.enable('sample'),
      manager.disable('sample'),
      manager.enable('sample'),
    ]);
    // Enabled, but it has been out of service in between.
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ enabled: true, state: 'activation-pending' }],
    });
    expect((await calls.health(SAMPLE, never())).ok).toBe(false);
  });
});
