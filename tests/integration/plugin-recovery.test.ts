import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, DEFAULT_PLUGIN_STORE } from '@trickstarr/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { basic, createApiHarness, KEY } from '../../apps/server/tests/support/api.js';
import {
  dataDirectory,
  executed,
  forgetRuns,
  installRequest,
} from '../../apps/server/tests/support/plugin-store.js';
import { signedIn, uiDirectory } from '../../apps/server/tests/support/ui.js';
import { API_KEY, ENV, PASSWORD } from '../support/env.js';

const harness = createApiHarness();
const ui = uiDirectory();
let data: ReturnType<typeof dataDirectory>;
const route = '/ui/api/plugins/maintenance';
const raw = { 'content-type': 'application/octet-stream' };

beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(async () => {
  await harness.stop();
  data.remove();
});
afterAll(() => {
  harness.remove();
  ui.remove();
});

function start(safe = true, settings: Readonly<Record<string, unknown>> = {}) {
  return harness.start({
    settings,
    uiDirectory: ui.directory,
    env: {
      TRICKSTARR_DATA_DIR: data.root,
      TRICKSTARR_PLUGIN_MODE: 'managed',
      TRICKSTARR_SAFE_MODE: String(safe),
    },
  });
}

function seed() {
  return data.open().then(async ({ manager, store }) => {
    await manager.install(installRequest({ version: '1.0.0' }, 'backup previous'));
    await manager.install(installRequest({ version: '2.0.0' }, 'backup desired'));
    await manager.install(installRequest({ id: 'asleep' }, 'backup disabled'));
    await manager.selectVersion('sample', '2.0.0');
    await manager.enable('sample');
    await store.close();
  });
}

async function safeSession(settings?: Readonly<Record<string, unknown>>) {
  const application = await start(true, settings);
  const { app } = application;
  const { read, write } = await signedIn(app);
  return {
    ...application,
    read,
    write,
    preflight: () => app.inject({ url: `${route}/preflight`, headers: read }),
    download: () => app.inject({ url: `${route}/backup`, headers: read }),
    restore: (
      payload: Buffer,
      headers: Readonly<Record<string, string>> = write,
      trusted = 'true',
    ) =>
      app.inject({
        method: 'POST',
        url: `${route}/restore?trusted=${trusted}`,
        headers: { ...headers, ...raw },
        payload,
      }),
  };
}

describe('safe mode', () => {
  it('does not discover via a supplied loader or examine a missing manual directory', async () => {
    const config = join(data.base, 'manual.yaml');
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        plugins: {
          allow: [
            {
              id: 'sample',
              manifestSha256: '0'.repeat(64),
              artifactSha256: '0'.repeat(64),
            },
          ],
        },
      }),
    );
    const discover = vi.fn(() => Promise.reject(new Error('must never discover')));
    const app = await createApplication({
      env: {
        ...ENV,
        TRICKSTARR_SAFE_MODE: 'true',
        TRICKSTARR_CONFIG_FILE: config,
        TRICKSTARR_PLUGIN_DIR: join(data.root, 'missing'),
      },
      loader: { discover },
    });
    try {
      expect(discover).not.toHaveBeenCalled();
      expect(app.registry.list()).toEqual([]);
      const response = await app.app.inject({
        url: '/admin/v1/plugins/maintenance/preflight',
        headers: basic(),
      });
      expect(response.statusCode).toBe(422);
      expect(response.body).toContain('PREFLIGHT_FAILED');
      expect(response.body).not.toContain(data.root);
    } finally {
      await app.stop();
    }
  });

  it('keeps core and operator routes usable without importing a wanted plugin', async () => {
    await seed();
    const before = readFileSync(data.lockfile);
    const { app, get, post, read, write, preflight } = await safeSession();
    expect((await get('/healthz')).statusCode).toBe(200);
    expect((await get('/readyz')).statusCode).toBe(200);
    expect((await get('/ui/api/status', read)).json()).toMatchObject({
      safeMode: true,
      pluginMode: 'managed',
    });
    expect((await get('/api/v1/providers')).json()).toEqual({ providers: [] });
    expect(
      (
        await post('/api/v1/search', {
          query: { title: 'Paper', category: 'movie' },
          providers: ['sample'],
        })
      ).json(),
    ).toMatchObject({ error: { code: 'UNAVAILABLE' } });
    expect((await preflight()).json()).toEqual({
      configVersion: 1,
      lockfileVersion: 1,
      migrationAvailable: true,
      backupVersion: 1,
    });
    expect(readFileSync(data.lockfile)).toEqual(before);
    const rolledBack = await app.inject({
      method: 'POST',
      url: '/ui/api/plugins/sample/rollback',
      headers: write,
      payload: { version: '1.0.0' },
    });
    expect(rolledBack.statusCode, rolledBack.body).toBe(200);
    expect(rolledBack.json()).toMatchObject({
      plugins: [
        { id: 'asleep', activeVersion: null },
        {
          id: 'sample',
          desiredVersion: '1.0.0',
          activeVersion: null,
        },
      ],
    });
    expect(executed()).toEqual([]);
    await harness.stop();
    await start(false);
    expect(executed()).toEqual(['sample@1.0.0']);
  });

  it('preserves the sole writer even when a second server starts in safe mode', async () => {
    const { store } = await data.open();
    const { preflight, app } = await safeSession();
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await preflight()).json()).toMatchObject({ error: { code: 'STORE_BUSY' } });
    await store.close();
  });
});

describe('verified managed recovery', () => {
  it('downloads and restores all versions from a backup without application or provider secrets', async () => {
    await seed();
    const secret = 'synthetic-provider-secret-in-config-only';
    const { app, download, restore, read, preflight } = await safeSession({
      providers: { uninstalled: { config: { token: secret } } },
    });
    const snapshot = await download();
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(snapshot.headers['content-disposition']).toBe(
      'attachment; filename="trickstarr-plugins.backup"',
    );
    expect(Number(snapshot.headers['content-length'])).toBe(snapshot.rawPayload.length);
    for (const value of [API_KEY, PASSWORD, secret, data.root])
      expect(snapshot.body).not.toContain(value);
    expect((await download()).rawPayload).toEqual(snapshot.rawPayload);
    const old = readFileSync(data.lockfile);
    writeFileSync(data.lockfile, 'damaged');
    expect((await preflight()).json()).toMatchObject({ error: { code: 'LOCKFILE_INVALID' } });

    const result = await restore(snapshot.rawPayload);
    expect(result.statusCode, result.body).toBe(204);
    expect(readFileSync(join(data.root, 'plugins/recovery/plugins.lock.json'), 'utf8')).toBe(
      'damaged',
    );
    expect(readFileSync(data.lockfile)).not.toEqual(old);
    const listed = await app.inject({ url: '/ui/api/plugins', headers: read });
    expect(listed.json()).toMatchObject({
      plugins: [
        {
          id: 'asleep',
          enabled: false,
          versions: [{ version: '1.0.0' }],
        },
        {
          id: 'sample',
          enabled: true,
          desiredVersion: '2.0.0',
          previousVersion: '1.0.0',
          versions: [{ version: '1.0.0' }, { version: '2.0.0' }],
        },
      ],
    });
    expect(executed()).toEqual([]);
    await harness.stop();
    await start(false);
    expect(executed()).toEqual(['sample@2.0.0']);
  });

  it('never exchanges the content of an installed version, unless the plugin is removed first', async () => {
    await seed();
    const { rawPayload } = await (await safeSession()).download();
    await harness.stop();
    data.remove();
    data = dataDirectory();
    const { manager, store } = await data.open();
    await manager.install(installRequest({ version: '1.0.0' }, 'other content'));
    await store.close();

    const { app, restore, write } = await safeSession();
    const before = readFileSync(data.lockfile);
    const files = data.files();
    const refused = await restore(rawPayload);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT' } });
    expect(readFileSync(data.lockfile)).toEqual(before);
    expect(data.files()).toEqual(files);

    const removed = await app.inject({
      method: 'DELETE',
      url: '/ui/api/plugins/sample',
      headers: write,
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await restore(rawPayload)).statusCode).toBe(204);
    // The same content is no conflict.
    expect((await restore(rawPayload)).statusCode).toBe(204);
  });

  it('requires operator authentication, CSRF and explicit trust, and refuses restore in normal mode', async () => {
    const { app, restore, download, read } = await safeSession();
    const { rawPayload } = await download();
    expect((await app.inject({ url: `${route}/backup`, headers: KEY })).statusCode).toBe(401);
    expect((await restore(rawPayload, read)).statusCode).toBe(403);
    expect((await restore(rawPayload, undefined, 'false')).statusCode).toBe(400);
    await harness.stop();
    const normal = await start(false);
    const response = await normal.app.inject({
      method: 'POST',
      url: '/admin/v1/plugins/maintenance/restore?trusted=true',
      headers: { ...basic(), ...raw, 'x-trickstarr-csrf': '1' },
      payload: rawPayload,
    });
    expect(response.json()).toMatchObject({ error: { code: 'PLUGIN_MAINTENANCE_UNAVAILABLE' } });
  });

  it('refuses corrupt, truncated, unsupported and over-quota backups without committing', async () => {
    await seed();
    const { download, restore } = await safeSession({
      plugins: { store: { ...DEFAULT_PLUGIN_STORE, maxPlugins: 1 } },
    });
    const { rawPayload } = await download();
    const old = readFileSync(data.lockfile);
    const unsupported = Buffer.from(rawPayload);
    unsupported.writeUInt8(2, 8);
    const badLength = Buffer.from(rawPayload);
    badLength.writeUInt32BE(0, 9);
    for (const [fixture, code] of [
      [rawPayload, 'QUOTA_EXCEEDED'],
      [Buffer.alloc(13), 'BACKUP_INVALID'],
      [unsupported, 'BACKUP_INVALID'],
      [badLength, 'BACKUP_INVALID'],
      [rawPayload.subarray(0, 12), 'BACKUP_INVALID'],
    ] as const) {
      const response = await restore(fixture);
      expect(response.json()).toMatchObject({ error: { code } });
      expect(readFileSync(data.lockfile)).toEqual(old);
    }
    await harness.stop();
    const any = await safeSession();
    const badDigest = Buffer.from(rawPayload);
    badDigest[badDigest.length - 1] = (badDigest.at(-1) ?? 0) ^ 1;
    const badArtifact = Buffer.from(rawPayload);
    const offset = 13 + badArtifact.readUInt32BE(9);
    badArtifact[offset] = (badArtifact[offset] ?? 0) ^ 1;
    for (const [fixture, code] of [
      [badDigest, 'BACKUP_INVALID'],
      [Buffer.concat([rawPayload, Buffer.from('extra')]), 'BACKUP_INVALID'],
      [rawPayload.subarray(0, -18), 'BACKUP_INVALID'],
      [badArtifact, 'DIGEST_MISMATCH'],
    ] as const) {
      expect((await any.restore(fixture)).json()).toMatchObject({ error: { code } });
      expect(readFileSync(data.lockfile)).toEqual(old);
    }
    expect(data.files().filter((path) => path.includes('/staging/'))).toEqual([]);
  });

  it('refuses an incompatible enabled plugin in preflight and restore', async () => {
    const { manager, store } = await data.open({ sdkVersion: '99.0.0' });
    await manager.install(installRequest({ sdk: '^99.0.0' }, 'future SDK'));
    await manager.enable('sample');
    await store.close();

    const { preflight, download, restore } = await safeSession();
    const before = readFileSync(data.lockfile);
    const check = await preflight();
    expect(check.json()).toMatchObject({ error: { code: 'PREFLIGHT_FAILED' } });
    expect(check.body).toContain('requires SDK');
    const snapshot = await download();
    expect(snapshot.statusCode).toBe(200);
    const rejected = await restore(snapshot.rawPayload);
    expect(rejected.json()).toMatchObject({ error: { code: 'PREFLIGHT_FAILED' } });
    expect(readFileSync(data.lockfile)).toEqual(before);
    expect(executed()).toEqual([]);
  });

  it('refuses to replace an unsupported lockfile or restore a backup with unsupported metadata', async () => {
    const { download, restore, preflight } = await safeSession();
    const { rawPayload } = await download();
    const content = Buffer.from(rawPayload.subarray(0, -32));
    const version = content.indexOf('"schemaVersion": 1') + '"schemaVersion": '.length;
    content.write('3', version);
    const rewritten = Buffer.concat([content, createHash('sha256').update(content).digest()]);
    expect((await restore(rewritten)).json()).toMatchObject({
      error: { code: 'LOCKFILE_UNSUPPORTED' },
    });
    const future = JSON.stringify({ schemaVersion: 3, mode: 'managed', plugins: [] });
    writeFileSync(data.lockfile, future);
    expect((await preflight()).json()).toMatchObject({ error: { code: 'LOCKFILE_UNSUPPORTED' } });
    expect((await restore(rawPayload)).json()).toMatchObject({
      error: { code: 'LOCKFILE_UNSUPPORTED' },
    });
    expect(readFileSync(data.lockfile, 'utf8')).toBe(future);
  });
});
