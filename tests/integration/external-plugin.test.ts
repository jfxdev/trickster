import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureScraper } from '@trickstarr/provider-testing';
import { releaseRef, searchQuerySchema, type SearchQueryInput } from '@trickstarr/sdk';
import { createApplication, type PluginPin } from '@trickstarr/server';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashOf, INFO, torrentOf } from '../../apps/server/tests/support/torrent.js';
import { captureLogs, ENV } from '../support/env.js';
import { pluginDirectory } from '../support/plugin-directory.js';

// The same external plugin that `pnpm test:pack` builds outside the workspace, bundled here
// against the SDK sources so that the whole startup path is covered offline. What happens to its
// releases afterwards is in `external-acceptance.test.ts`.
const fixture = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const plugins = pluginDirectory();
const REEL = { slug: 'reel', title: 'External Reel', hash: hashOf('sha1', INFO.v1) };
let pin: PluginPin;

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: [fixture('../external-consumer/plugin.ts')],
    alias: { '@trickstarr/sdk': fixture('../../packages/sdk/src/index.ts') },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const [bundle] = outputFiles;
  if (bundle === undefined) throw new Error('esbuild wrote nothing');
  const manifest = readFileSync(fixture('../external-consumer/manifest.json'));
  pin = plugins.install('external', manifest, bundle.contents);
});
afterAll(() => {
  plugins.remove();
});

function start({ allow = [pin], enabled = true } = {}) {
  const config = join(plugins.base, 'config');
  mkdirSync(config, { recursive: true });
  const file = join(config, 'trickstarr.yaml');
  // JSON is valid YAML.
  writeFileSync(
    file,
    JSON.stringify({ version: 1, plugins: { allow }, providers: { external: { enabled } } }),
  );
  return createApplication({
    env: { ...ENV, TRICKSTARR_CONFIG_FILE: file, TRICKSTARR_PLUGIN_DIR: plugins.root },
    scrapers: {
      create: (manifest, { signal }) =>
        createFixtureScraper({
          manifest,
          signal,
          routes: [
            { path: '/search', body: JSON.stringify({ items: [REEL] }) },
            { path: '/items/reel.json', body: JSON.stringify(REEL) },
            { path: '/items/reel.torrent', body: torrentOf(INFO.v1) },
          ],
        }),
    },
    logDestination: captureLogs().destination,
  });
}

describe('an external plugin', () => {
  it('is loaded from the plugin directory and runs, although it carries its own SDK', async () => {
    const application = await start();
    const { calls } = application;
    const external = { id: 'external', version: '1.0.0' };
    const { signal } = new AbortController();
    const search = (input: SearchQueryInput) =>
      calls.search(external, searchQuerySchema.parse(input), signal);

    expect(await search({ category: 'movie', title: 'reel' })).toMatchObject({
      ok: true,
      provider: external,
      value: { items: [{ ref: 'external:reel', metadata: { name: 'External Reel' } }] },
    });
    expect(await search({ category: 'game', title: 'reel' })).toMatchObject({
      error: { code: 'UNSUPPORTED_CAPABILITY' },
    });
    expect(await calls.resolve(external, releaseRef('other:0'), signal)).toMatchObject({
      error: { code: 'INVALID_REFERENCE' },
    });
    expect(await calls.health(external, signal)).toMatchObject({
      value: { status: 'healthy' },
    });

    await application.stop();
    expect(calls.providers()).toMatchObject([{ lifecycle: 'stopped', active: 0 }]);
  });

  it('takes part in a search', async () => {
    const application = await start();
    const response = await application.search.search(
      { query: { category: 'movie', title: 'reel' }, providers: ['external'] },
      { signal: new AbortController().signal },
    );
    expect(response).toMatchObject({
      partial: false,
      items: [
        {
          provider: { id: 'external', version: '1.0.0' },
          ref: 'external:reel',
          release: { providerId: 'external', metadata: { name: 'External Reel' } },
        },
      ],
    });
    await application.stop();
  });

  it('resolves what it has found', async () => {
    const application = await start();
    const { signal } = new AbortController();
    const { items } = await application.search.search(
      { query: { category: 'movie', title: 'reel' } },
      { signal },
    );
    expect(
      await application.resolution.resolve(items[0]?.release.id ?? '', { signal }),
    ).toMatchObject({
      ok: true,
      value: {
        provider: { id: 'external', version: '1.0.0' },
        artifact: { type: 'torrent', infoHash: REEL.hash, metadata: { name: 'External Reel' } },
        identity: { status: 'verified', infoHash: REEL.hash },
      },
    });
    await application.stop();
  });

  it('is listed but not in service when it is disabled', async () => {
    const application = await start({ enabled: false });
    expect(application.sources()).toMatchObject([{ providerId: 'external', health: 'disabled' }]);
    await application.stop();
  });

  it('stops startup when it does not match its pin', async () => {
    await expect(
      start({ allow: [{ ...pin, artifactSha256: '0'.repeat(64) }] }),
    ).rejects.toMatchObject({
      code: 'PLUGINS_INVALID',
      issues: ['external: plugin.mjs does not match its pinned digest (DIGEST_MISMATCH)'],
    });
  });
});
