import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickster/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  githubSelection,
  npmSelection,
  publishGithub,
  publishNpm,
  SOURCE_HOSTS,
} from '../../apps/server/tests/support/acquisition.js';
import { basic } from '../../apps/server/tests/support/api.js';
import {
  startFixtureNetwork,
  type FixtureNetwork,
} from '../../apps/server/tests/support/fixture-network.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { signedIn, uiDirectory } from '../../apps/server/tests/support/ui.js';
import { declarativeBundle } from '../support/declarative-plugin.js';
import { captureLogs, ENV } from '../support/env.js';

let network: FixtureNetwork;
let data: ReturnType<typeof dataDirectory>;
let application: Application | undefined;
let ui: ReturnType<typeof uiDirectory>;
beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
afterAll(() => network.close());
beforeEach(() => {
  data = dataDirectory();
  ui = uiDirectory();
});
afterEach(async () => {
  await application?.stop();
  application = undefined;
  network.reset();
  ui.remove();
  data.remove();
});

async function start(desired: readonly object[], mode = 'declarative'): Promise<Application> {
  await application?.stop();
  application = undefined;
  const config = join(data.base, 'trickster.yaml');
  const plugins = mode === 'declarative' ? { mode, desired, bundleDirectory: data.base } : { mode };
  writeFileSync(config, JSON.stringify({ version: 1, plugins }));
  application = await createApplication({
    env: { ...ENV, TRICKSTER_CONFIG_FILE: config, TRICKSTER_DATA_DIR: data.root },
    network: network.overrides,
    uiDirectory: ui.directory,
    logDestination: captureLogs().destination,
  });
  return application;
}
const find = (id: string, version?: string, options?: Parameters<typeof declarativeBundle>[3]) =>
  declarativeBundle(data.base, id, version, options);
type LocalPin = ReturnType<typeof find>['pin'];

const registry = ({ registry }: Application) =>
  registry.list().map(({ manifest }) => [manifest.id, manifest.version]);
const lockfile = () => readFileSync(data.lockfile, 'utf8');
const artifactPaths = () => data.files().filter((path) => path.endsWith('plugin.mjs'));
const { signal } = new AbortController();

describe('declarative plugins through the server', () => {
  it('applies one full set, supports disabled entries, and restarts offline with the same committed bytes', async () => {
    const { pin, archive } = find('sample');
    const { pin: other, archive: second } = find('second', '2.0.0');
    publishNpm(network, archive);
    publishGithub(network, second);
    const desired = [
      { ...pin, source: npmSelection },
      { ...other, source: githubSelection, enabled: false },
    ];
    expect(registry(await start(desired))).toEqual([['sample', '1.0.0']]);
    expect(network.connections.length).toBeGreaterThan(0);
    expect(artifactPaths()).toHaveLength(2);
    const committed = lockfile();

    network.reset();
    const restarted = await start(desired.toReversed());
    expect(network.connections).toEqual([]);
    expect(lockfile()).toBe(committed);
    expect(registry(restarted)).toEqual([['sample', '1.0.0']]);
    expect(restarted.acquisition).toBeUndefined();

    const { app } = restarted;
    const session = await signedIn(app);
    const get = (path: string) => app.inject({ url: `/ui/api/${path}`, headers: session.read });
    expect((await get('status')).json()).toMatchObject({ pluginMode: 'declarative' });
    expect((await get('plugins')).json()).toMatchObject({
      mode: 'declarative',
      restartRequired: false,
      plugins: [
        { id: 'sample', state: 'active' },
        { id: 'second', state: 'disabled' },
      ],
    });
    expect((await get('plugins/sample')).json()).toMatchObject({ activeVersion: '1.0.0' });
    const diagnostics = await get('diagnostics/sample');
    expect(diagnostics.statusCode).toBe(200);
    expect(diagnostics.json()).toMatchObject({
      lifecycle: 'ready',
      version: '1.0.0',
      manifestValid: true,
    });
    const probe = await app.inject({
      method: 'POST',
      url: '/ui/api/diagnostics/sample',
      headers: session.write,
      payload: { action: 'health' },
    });
    expect(probe.statusCode).toBe(200);
    expect(probe.json()).toMatchObject({ kind: 'health', status: 'healthy' });
    expect((await get('plugins')).body).not.toContain(data.base);
    const blocked = await app.inject({
      method: 'POST',
      url: '/ui/api/plugins/sample/disable',
      headers: session.write,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: 'PLUGINS_DECLARATIVE' } });
    const api = await app.inject({
      method: 'POST',
      url: '/admin/v1/plugin-previews',
      payload: { source: npmSelection },
      headers: { ...basic(), 'x-trickster-csrf': '1' },
    });
    expect(api.statusCode).toBe(409);
    await expect(restarted.plugins?.enable('second')).rejects.toMatchObject({
      reason: 'PLUGINS_DECLARATIVE',
    });
    expect(network.connections).toEqual([]);
    expect(lockfile()).toBe(committed);
    await expect(start([], 'managed')).rejects.toMatchObject({ reason: 'LOCKFILE_UNSUPPORTED' });
    expect(lockfile()).toBe(committed);
  });

  it.each([
    {
      fault: 'a missing archive',
      change: (pin: LocalPin) => ({ ...pin, source: { ...pin.source, path: 'missing.tgz' } }),
    },
    {
      fault: 'a mismatched archive digest',
      change: (pin: LocalPin) => ({ ...pin, archiveDigest: '0'.repeat(64) }),
    },
    {
      fault: 'a mismatched artifact digest',
      change: (pin: LocalPin) => ({ ...pin, artifactSha256: '0'.repeat(64) }),
    },
    {
      fault: 'a different version',
      change: (pin: LocalPin) => ({ ...pin, version: '1.1.0' }),
    },
    {
      fault: 'a different provider ID',
      change: (pin: LocalPin) => ({ ...pin, id: 'unrelated' }),
    },
    {
      fault: 'a symlink to the archive',
      change: (pin: LocalPin) => {
        symlinkSync(join(data.base, pin.source.path), join(data.base, 'linked.tgz'));
        return { ...pin, source: { ...pin.source, path: 'linked.tgz' } };
      },
    },
  ])('preserves the last committed state with $fault', async ({ change }) => {
    const { pin: first } = find('sample');
    const { pin: update } = find('sample', '2.0.0');
    const { pin: second } = find('second');
    await start([first]);
    const committed = lockfile();
    const artifacts = artifactPaths();

    const recovered = await start([update, change(second)]);
    const { read } = await signedIn(recovered.app);
    const response = await recovered.app.inject({ url: '/ui/api/plugins', headers: read });
    const status = response.json<{ mode: string; reconciliationError?: string }>();
    expect(status.mode).toBe('declarative');
    expect(status.reconciliationError).toMatch(/^[A-Z_]+$/);
    expect(registry(recovered)).toEqual([['sample', '1.0.0']]);
    expect(lockfile()).toBe(committed);
    expect(artifactPaths()).toEqual(artifacts);
  });

  it('accepts a valid declaration after a conflict and prunes a removed set', async () => {
    const { pin: first } = find('sample');
    const { pin: update } = find('sample', '2.0.0');
    const { pin: second } = find('second');
    await start([first]);
    const committed = lockfile();
    const conflict = await start([{ ...first, artifactSha256: '0'.repeat(64) }]);
    expect(registry(conflict)).toEqual([['sample', '1.0.0']]);
    expect(lockfile()).toBe(committed);

    const changed = await start([{ ...update, enabled: false }, second]);
    expect(registry(changed)).toEqual([['second', '1.0.0']]);
    expect(await changed.plugins?.status()).toMatchObject({
      plugins: [
        { id: 'sample', previousVersion: '1.0.0', desiredVersion: '2.0.0', state: 'disabled' },
        { id: 'second', state: 'active' },
      ],
    });
    expect(registry(await start([]))).toEqual([]);
    expect(artifactPaths()).toEqual([]);
  });

  it('does not commit a set whose code fails registration and can restart from the reverted declaration', async () => {
    const { pin: first } = find('sample');
    const { pin: broken } = find('sample', '2.0.0', {
      extra: 'throw new TypeError("private-value");',
    });
    await start([first]);
    const before = lockfile();
    await expect(start([broken])).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
      issues: ['sample: failed to load (TypeError)'],
    });
    expect(lockfile()).toBe(before);
    rmSync(join(data.base, first.source.path));
    expect(registry(await start([first]))).toEqual([['sample', '1.0.0']]);
    expect(artifactPaths()).toHaveLength(1);
  });

  it('rejects an unusable first declaration and repairs a damaged committed copy from the pinned archive', async () => {
    const { pin } = find('sample');
    await expect(start([{ ...pin, archiveDigest: '0'.repeat(64) }])).rejects.toMatchObject({
      reason: 'DIGEST_MISMATCH',
    });
    await start([pin]);
    const [artifact = 'missing'] = artifactPaths();
    rmSync(join(data.root, artifact));
    expect(registry(await start([pin]))).toEqual([['sample', '1.0.0']]);
    expect(artifactPaths()).toHaveLength(1);
    expect(artifactPaths()).not.toContain(artifact);
  });

  it('retains the previous version for offline rollback and prunes superseded versions', async () => {
    const { pin: first } = find('sample');
    const { pin: second } = find('sample', '2.0.0');
    const { pin: third } = find('sample', '3.0.0');
    await start([first]);
    await start([second]);
    await start([third]);
    expect(artifactPaths()).toHaveLength(2);
    expect(artifactPaths().some((path) => path.includes('/1.0.0/'))).toBe(false);

    rmSync(join(data.base, second.source.path));
    const rolledBack = await start([second]);
    expect(registry(rolledBack)).toEqual([['sample', '2.0.0']]);
    expect(await rolledBack.plugins?.status()).toMatchObject({
      plugins: [{ desiredVersion: '2.0.0', previousVersion: '3.0.0' }],
    });
  });

  it('binds references and cursors to pinned bytes and keeps public release GUIDs stable', async () => {
    const original = find('sample', '1.0.0', { name: 'old' });
    const query = { category: 'movie', title: 'reel', pageSize: 1 } as const;
    const search = ({ search }: Application, cursor?: string) =>
      search.search({ query, ...(cursor === undefined ? {} : { cursor }) }, { signal });
    const first = await search(await start([original.pin]));
    const old = first.items[0];
    const cursor = first.nextCursor;
    if (old === undefined || cursor == null) throw new Error('expected a release and cursor');
    const restarted = await start([original.pin]);
    await expect(restarted.resolution.resolve(old.release.id, { signal })).resolves.toMatchObject({
      ok: true,
    });
    await expect(search(restarted, cursor)).resolves.toMatchObject({ items: [expect.any(Object)] });

    const without = await start([]);
    await expect(without.resolution.resolve(old.release.id, { signal })).resolves.toMatchObject({
      error: { code: 'UNKNOWN_PROVIDER' },
    });
    const replacement = await start([find('sample', '1.0.0', { name: 'new' }).pin]);
    await expect(replacement.resolution.resolve(old.release.id, { signal })).resolves.toMatchObject(
      { error: { code: 'VERSION_MISMATCH' } },
    );
    await expect(search(replacement, cursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    const newPage = await search(replacement);
    expect(newPage.items[0]?.guid).toBe(old.guid);
    expect(newPage.items[0]?.release.metadata.name).toBe('new');
  });
});
