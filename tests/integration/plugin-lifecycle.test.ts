import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application, type SearchResponse } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tgz } from '../../apps/server/tests/support/archive.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { captureLogs, ENV } from '../support/env.js';
import { sha256 } from '../support/plugin-directory.js';
import { sampleManifestInput } from '../support/sample-provider.js';

/** Lets a test hold up what the plugins do. They are external modules, which only share this object. */
const shared = globalThis as { pluginGate?: (() => Promise<void>) | undefined };

let data: ReturnType<typeof dataDirectory>;
let logs: ReturnType<typeof captureLogs>;
const started: Application[] = [];
beforeEach(() => {
  data = dataDirectory();
  logs = captureLogs();
});
afterEach(async () => {
  shared.pluginGate = undefined;
  await Promise.all(started.splice(0).map((application) => application.stop()));
  data.remove();
});

async function start(): Promise<Application> {
  const file = join(data.base, 'trickstarr.yaml');
  writeFileSync(file, 'version: 1\n');
  const application = await createApplication({
    env: {
      ...ENV,
      TRICKSTARR_CONFIG_FILE: file,
      TRICKSTARR_PLUGIN_MODE: 'managed',
      TRICKSTARR_DATA_DIR: data.root,
    },
    logDestination: logs.destination,
  });
  started.push(application);
  return application;
}
async function restart(): Promise<Application> {
  await started.pop()?.stop();
  return start();
}

/** An archive as an author publishes it. The module knows nothing about this repository. */
function release(version: string, extra = ''): Buffer {
  const manifest = JSON.stringify({
    ...sampleManifestInput,
    version,
    capabilities: {
      transports: ['http'],
      pagination: { mode: 'cursor', maxPageSize: 1 },
      searchFields: [],
    },
  });
  const plugin = `${extra}
const metadata = { name: 'Reel ${version}', description: null, bio: null, releaseDate: null, attributes: {} };
export default {
  manifest: ${manifest},
  async search({ cursor }) {
    const page = Number(cursor ?? 0);
    const item = {
      ref: '${version}:' + page, category: 'movie', metadata,
      infoHash: null, sizeBytes: null, seeders: null, provenance: {},
    };
    return { items: [item], ...(page < 2 ? { nextCursor: String(page + 1) } : {}) };
  },
  async resolve(ref) {
    await globalThis.pluginGate?.();
    if (!ref.startsWith('${version}:')) throw new Error('issued by another version');
    return {
      type: 'magnet', uri: 'magnet:?xt=urn:btih:${'a'.repeat(40)}', category: 'movie', metadata,
      infoHash: null, expiresAt: null, provenance: {},
    };
  },
  health: async () => ({ status: 'healthy', checkedAt: 0 }),
};`;
  return tgz([
    { name: 'package/manifest.json', content: manifest },
    { name: 'package/plugin.mjs', content: plugin },
  ]);
}

async function acquire({ acquisition }: Application, archive: Buffer) {
  if (acquisition === undefined) throw new Error('not managed');
  const { plugin } = await acquisition.install(
    { type: 'local', content: archive },
    { trusted: true, archive: sha256(archive) },
  );
  return { trusted: true, expected: plugin } as const;
}
const managerOf = ({ plugins }: Application) => {
  if (plugins === undefined) throw new Error('not managed');
  return plugins;
};

const { signal } = new AbortController();
const search = (application: Application, cursor?: string) =>
  application.search.search(
    {
      query: { category: 'movie', title: 'reel', pageSize: 1 },
      ...(cursor === undefined ? {} : { cursor }),
    },
    { signal },
  );
const resolve = (application: Application, id: string) =>
  application.resolution.resolve(id, { signal });
const names = ({ items }: SearchResponse) => items.map((item) => item.release.metadata.name);
const idOf = ({ items }: SearchResponse) => items[0]?.release.id ?? '';
const failed = (code: string) => ({ ok: false, error: { code } });

/** A server that runs the first version. */
async function running(): Promise<Application> {
  const first = await start();
  await acquire(first, release('1.0.0'));
  await managerOf(first).enable('sample');
  return restart();
}

describe('an external plugin', () => {
  it('is updated and rolled back, and each version only sees what it has issued', async () => {
    const first = await running();
    const old = await search(first);
    expect(names(old)).toEqual(['Reel 1.0.0']);

    // The update is prepared while the first version goes on.
    const approval = await acquire(first, release('1.1.0'));
    await expect(
      managerOf(first).selectVersion('sample', '1.1.0', approval),
    ).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'version-pending', active: { version: '1.0.0' } }],
    });
    expect(names(await search(first, old.nextCursor))).toEqual(['Reel 1.0.0']);
    expect(await resolve(first, idOf(old))).toMatchObject({ ok: true });

    const second = await restart();
    expect(managerOf(second)).toBeDefined();
    await expect(managerOf(second).status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'active', active: { version: '1.1.0' }, previousVersion: '1.0.0' }],
    });
    expect(await resolve(second, idOf(old))).toMatchObject(failed('VERSION_MISMATCH'));
    await expect(search(second, old.nextCursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    const updated = await search(second);
    expect(names(updated)).toEqual(['Reel 1.1.0']);

    await managerOf(second).rollback('sample', '1.0.0');
    const third = await restart();
    expect(names(await search(third))).toEqual(['Reel 1.0.0']);
    expect(await resolve(third, idOf(updated))).toMatchObject(failed('VERSION_MISMATCH'));
    // What the first version has issued is good again.
    expect(await resolve(third, idOf(old))).toMatchObject({ ok: true });
  });

  it('leaves service at once when it is disabled, and is not loaded any more afterwards', async () => {
    const application = await running();
    const found = await search(application);
    const id = idOf(found);
    let open = (): void => undefined;
    let entered = false;
    shared.pluginGate = () => {
      entered = true;
      return new Promise((done) => (open = done));
    };
    const call = resolve(application, id);
    await vi.waitFor(() => {
      expect(entered).toBe(true);
    });

    await expect(managerOf(application).disable('sample')).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'draining', activeCalls: 1 }],
    });
    expect(await resolve(application, id)).toMatchObject(failed('PROVIDER_STOPPED'));
    // Not from the cache either, where this page still is.
    await expect(search(application)).resolves.toMatchObject({
      items: [],
      partial: true,
      providers: [{ status: 'failed', error: { code: 'PROVIDER_STOPPED' } }],
    });
    open();
    expect(await call).toMatchObject({ ok: true });
    await expect(managerOf(application).status()).resolves.toMatchObject({
      plugins: [{ state: 'stopped', activeCalls: 0 }],
    });

    const next = await restart();
    expect(next.registry.list()).toEqual([]);
    expect(await resolve(next, id)).toMatchObject(failed('UNKNOWN_PROVIDER'));
    await expect(managerOf(next).status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'disabled' }],
    });
  });

  it('keeps the store to its server until the last call has ended', async () => {
    const application = await running();
    const id = idOf(await search(application));
    let open = (): void => undefined;
    let entered = false;
    shared.pluginGate = () => {
      entered = true;
      return new Promise((done) => (open = done));
    };
    const call = resolve(application, id);
    await vi.waitFor(() => {
      expect(entered).toBe(true);
    });
    await managerOf(application).remove('sample');
    started.pop();
    let ended = false;
    const stopped = application.stop().then(() => (ended = true));
    // The files of what still runs are safe, because nobody else gets the store.
    await expect(start()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
    expect(data.files().filter((path) => path.endsWith('plugin.mjs'))).toHaveLength(1);
    expect(ended).toBe(false);
    open();
    expect(await call).toMatchObject({ ok: true });
    await stopped;
    expect((await start()).registry.list()).toEqual([]);
    expect(data.files().filter((path) => path.endsWith('plugin.mjs'))).toEqual([]);
  });
});

describe('an update that cannot be activated', () => {
  const failing = async () => {
    const application = await running();
    await acquire(application, release('1.1.0', 'throw new TypeError("secret-value");'));
    // Its files are intact and it fits the SDK. Only running it shows the problem.
    await managerOf(application).selectVersion('sample', '1.1.0');
    const before = data.files();
    const state = readFileSync(data.lockfile, 'utf8');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const start = restart();
      await expect(start).rejects.toMatchObject({
        code: 'PROVIDERS_INVALID',
        issues: ['sample: failed to load (TypeError)'],
      });
      await expect(start).rejects.not.toThrow('secret-value');
    }
    // Nothing was changed, and no other version was started instead.
    expect(data.files()).toEqual(before);
    expect(readFileSync(data.lockfile, 'utf8')).toBe(state);
  };

  it('stops the start, and is rolled back by whoever opens the store without running it', async () => {
    await failing();
    // What a safe mode does.
    const { manager, store } = await data.open({ active: [] });
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [{ state: 'activation-pending', previousVersion: '1.0.0', active: null }],
    });
    await manager.rollback('sample', '1.0.0');
    await store.close();
    expect(names(await search(await start()))).toEqual(['Reel 1.0.0']);
  });

  it.each([
    ['going back', { desiredVersion: '1.0.0', previousVersion: null }, ['Reel 1.0.0']],
    ['disabling it', { enabled: false }, []],
  ])('can be repaired by %s in the lockfile, as documented', async (_name, change, expected) => {
    await failing();
    const { plugins, ...rest } = JSON.parse(readFileSync(data.lockfile, 'utf8')) as {
      plugins: object[];
    };
    const edited = { ...rest, plugins: plugins.map((plugin) => ({ ...plugin, ...change })) };
    writeFileSync(data.lockfile, JSON.stringify(edited, null, 2));
    const application = await start();
    expect(names(await search(application))).toEqual(expected);
    // The version that failed is still there, and can be removed now.
    if (!('enabled' in change)) {
      await expect(managerOf(application).removeVersion('sample', '1.1.0')).resolves.toMatchObject({
        plugins: [{ versions: [{ version: '1.0.0' }] }],
      });
    }
  });
});
