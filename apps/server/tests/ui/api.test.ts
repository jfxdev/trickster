import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SDK_VERSION } from '@trickster/sdk';
import { createFakeClock } from '@trickster/provider-testing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { PluginManagementStatus } from '../../src/application/plugins/plugin-manager.js';
import { toPlugins } from '../../src/api/ui/mapping.js';
import type { PluginsResponseDto, ResolutionDto, SearchResponseDto } from '../../src/contract.js';
import { SERVER_VERSION } from '../../src/infrastructure/version.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { basic, createApiHarness, KEY } from '../support/api.js';
import { dataDirectory, installRequest } from '../support/plugin-store.js';
import { signedIn, uiDirectory } from '../support/ui.js';

const harness = createApiHarness();
const files = uiDirectory();
const start = (options: Parameters<typeof harness.start>[0] = {}) =>
  harness.start({ uiDirectory: files.directory, ...options });
afterEach(() => harness.stop());
afterAll(() => {
  harness.remove();
  files.remove();
});

const FOUND = fakeRelease('secret-reference', {
  metadata: { name: 'Paper', description: null, bio: null, releaseDate: null, attributes: {} },
});

describe('operator API of the web UI', () => {
  it('describes the service', async () => {
    const { app } = await start({ clock: createFakeClock(Date.UTC(2026, 0, 1)) });
    const { read } = await signedIn(app);
    expect((await app.inject({ url: '/ui/api/status', headers: read })).json()).toEqual({
      ready: true,
      version: SERVER_VERSION,
      sdkVersion: SDK_VERSION,
      startedAt: '2026-01-01T00:00:00.000Z',
      pluginMode: 'manual',
    });
    expect(SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('answers like version 1 of the public API, and shares its references', async () => {
    const { app, get, post } = await start({
      sources: [{ id: 'one', find: () => ({ items: [FOUND] }) }],
    });
    const { read, write } = await signedIn(app);
    const providers = await app.inject({ url: '/ui/api/v1/providers', headers: read });
    expect(providers.json()).toEqual((await get('/api/v1/providers')).json());

    const query = { category: 'movie', title: 'paper' };
    const search = { method: 'POST', url: '/ui/api/v1/search', headers: write } as const;
    const found = await app.inject({ ...search, payload: { query } });
    expect(found.statusCode).toBe(200);
    expect(found.body).not.toContain('secret-reference');
    const [release] = found.json<SearchResponseDto>().items;
    expect(release?.metadata.name).toBe('Paper');

    const id = release?.id ?? '';
    const resolved = await app.inject({
      method: 'POST',
      url: `/ui/api/v1/releases/${id}/resolve`,
      headers: write,
    });
    expect(resolved.json<ResolutionDto>().artifact.type).toBe('magnet');
    expect((await post(`/api/v1/releases/${id}/resolve`)).statusCode).toBe(200);

    const invalid = await app.inject({ ...search, payload: { query: { ...query, title: '' } } });
    expect(invalid.statusCode).toBe(400);
  });

  it('stays out of the public document', async () => {
    const { get } = await start();
    const document = (await get('/openapi.json', basic())).body;
    expect(document).not.toContain('/ui');
    expect(document).not.toMatch(/csrf|FORBIDDEN/i);
  });

  it('has an end that the pages do not reach', async () => {
    const { app } = await start();
    const { read } = await signedIn(app);
    for (const url of ['/ui/api', '/ui/api/', '/ui/api/unknown', '/ui/api/v1/unknown']) {
      const response = await app.inject({ url, headers: read });
      expect(response.statusCode, url).toBe(404);
      expect(response.headers['content-type'], url).toContain('application/json');
    }
  });
});

describe('plugins', () => {
  const read = async (options: Parameters<typeof start>[0]) => {
    const { app } = await start(options);
    const session = await signedIn(app);
    return app.inject({ url: '/ui/api/plugins', headers: session.read });
  };

  it('has nothing to list if the configuration names them', async () => {
    expect((await read({})).json()).toEqual({
      mode: 'manual',
      restartRequired: false,
      plugins: [],
      removed: [],
    });
  });

  it('lists the store, without paths', async () => {
    const data = dataDirectory();
    try {
      const { store, manager } = await data.open();
      await manager.install(installRequest());
      await store.close();
      const response = await read({
        env: { TRICKSTER_PLUGIN_MODE: 'managed', TRICKSTER_DATA_DIR: data.root },
      });
      const { mode, plugins } = response.json<PluginsResponseDto>();
      expect(response.statusCode).toBe(200);
      expect(mode).toBe('managed');
      expect(plugins).toHaveLength(1);
      expect(plugins[0]?.versions[0]?.source).toEqual({ type: 'local' });
      expect(response.body).not.toContain(data.base);
    } finally {
      await harness.stop();
      data.remove();
    }
  });

  it('says so if the store cannot be read', async () => {
    const data = mkdtempSync(join(tmpdir(), 'trickster-data-'));
    try {
      const { app } = await start({
        env: { TRICKSTER_PLUGIN_MODE: 'managed', TRICKSTER_DATA_DIR: data },
      });
      const session = await signedIn(app);
      writeFileSync(join(data, 'plugins.lock.json'), '{');
      const response = await app.inject({ url: '/ui/api/plugins', headers: session.read });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'UNAVAILABLE', message: 'The plugin store cannot be read' },
      });
      expect(response.body).not.toContain(data);
    } finally {
      await harness.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('names every field that leaves the server', () => {
    const version = {
      sdk: '^0.2.0',
      compatible: true,
      manifestSha256: 'm',
      artifactSha256: 'a',
      manifestBytes: 10,
      artifactBytes: 100,
      installedAt: '2026-01-01T00:00:00.000Z',
      secret: 'secret',
    };
    const npm = {
      type: 'npm' as const,
      registry: 'https://registry.example',
      package: '@scope/plugin',
      version: '1.0.0',
      integrity: 'sha512-x',
    };
    const github = {
      type: 'github' as const,
      repository: 'owner/repository',
      tag: 'v2',
      asset: 'plugin.tgz',
      assetSha256: 'g',
    };
    const status = {
      restartRequired: undefined,
      removed: [{ id: 'gone', version: '1.0.0', secret: 'secret' }],
      plugins: [
        {
          id: 'one',
          enabled: true,
          desiredVersion: '2.0.0',
          previousVersion: '1.0.0',
          active: { version: '1.0.0', secret: 'secret' },
          pendingActivation: undefined,
          secret: 'secret',
          versions: [
            { ...version, version: '1.0.0', source: { ...npm, secret: 'secret' } },
            { ...version, version: '2.0.0', source: { ...github, secret: 'secret' } },
          ],
        },
      ],
    } as unknown as PluginManagementStatus;

    const result = toPlugins(status);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result).toMatchObject({
      mode: 'managed',
      restartRequired: null,
      removed: [{ id: 'gone', version: '1.0.0' }],
      plugins: [
        {
          activeVersion: '1.0.0',
          pendingActivation: null,
          versions: [{ source: npm, sizeBytes: 110 }, { source: github }],
        },
      ],
    });
  });
});

it('keeps the key of the API away from the page', async () => {
  const { app } = await start();
  const page = await app.inject('/ui/');
  expect(page.body).not.toContain(KEY['x-api-key']);
});
