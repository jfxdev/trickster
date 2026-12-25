import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureScraper } from '@trickster/provider-testing';
import { createApplication, type Application } from '@trickster/server';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, one, parseXml } from '../../apps/server/tests/support/xml.js';
import { API_KEY, captureLogs, ENV, PASSWORD } from '../support/env.js';
import { pluginDirectory } from '../support/plugin-directory.js';

// From a request over a real connection to a plugin that was loaded from its directory, and back.
const fixture = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const plugins = pluginDirectory();
const logs = captureLogs();
const PUBLIC_URL = 'https://trickster.example';
const key = { 'x-api-key': API_KEY };
const magnet = `magnet:?xt=urn:btih:${'b'.repeat(40)}`;
let application: Application;
let address: string;

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: [fixture('../external-consumer/plugin.ts')],
    alias: { '@trickster/sdk': fixture('../../packages/sdk/src/index.ts') },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const manifest = readFileSync(fixture('../external-consumer/manifest.json'));
  const pin = plugins.install('external', manifest, outputFiles[0]?.contents ?? '');
  const config = join(plugins.base, 'trickster.yaml');
  const settings = {
    version: 1,
    plugins: { allow: [pin] },
    providers: { external: { enabled: true } },
  };
  // JSON is valid YAML.
  writeFileSync(config, JSON.stringify(settings));
  application = await createApplication({
    env: {
      ...ENV,
      TRICKSTER_LOG_LEVEL: 'debug',
      TRICKSTER_CONFIG_FILE: config,
      TRICKSTER_PLUGIN_DIR: plugins.root,
      TRICKSTER_PUBLIC_URL: PUBLIC_URL,
    },
    scrapers: {
      create: (manifest, { signal }) =>
        createFixtureScraper({
          manifest,
          signal,
          routes: [{ path: '/search', body: '["External Reel"]' }, { path: '/item' }],
        }),
    },
    logDestination: logs.destination,
  });
  address = await application.start();
});
afterAll(async () => {
  await application.stop();
  plugins.remove();
});

interface Release {
  readonly id: string;
  readonly guid: string;
}

async function search(): Promise<Release> {
  const response = await fetch(`${address}/api/v1/search`, {
    method: 'POST',
    headers: { ...key, 'content-type': 'application/json' },
    body: JSON.stringify({ query: { category: 'movie', title: 'reel' } }),
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('external:0');
  const [release] = (JSON.parse(text) as { items: Release[] }).items;
  if (release === undefined) throw new Error('Nothing found');
  return release;
}

describe('an external provider behind the API', () => {
  it('is listed without its files', async () => {
    const response = await fetch(`${address}/api/v1/providers`, { headers: key });
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      providers: [{ id: 'external', version: '1.0.0', lifecycle: 'ready', health: 'healthy' }],
    });
    expect(body).not.toContain(plugins.base);
  });

  it('is searched and resolved through REST', async () => {
    const [first, second] = [await search(), await search()];
    expect(second.guid).toBe(first.guid);
    expect(second.id).not.toBe(first.id);
    const response = await fetch(`${address}/api/v1/releases/${first.id}/resolve`, {
      method: 'POST',
      headers: key,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      guid: first.guid,
      provider: { id: 'external' },
      artifact: { type: 'magnet', uri: magnet },
    });
  });

  it('is searched and resolved through Torznab', async () => {
    const query = `t=movie&q=reel&apikey=${API_KEY}`;
    const feed = await (await fetch(`${address}/torznab/api?${query}`)).text();
    const [item] = all(one(parseXml(feed), 'channel'), 'item');
    expect(one(item, 'title')?.text).toBe('External Reel');
    expect(one(item, 'guid')?.text).toBe((await search()).guid);
    const link = one(item, 'link')?.text ?? '';
    expect(link.startsWith(`${PUBLIC_URL}/torznab/download?`)).toBe(true);

    const response = await fetch(link.replace(PUBLIC_URL, address), { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(magnet);
  });

  it('has left nothing private in the log', () => {
    expect(logs.text()).toContain('/torznab/download');
    for (const secret of [API_KEY, PASSWORD, 'external:0', 'magnet:', 'signature', 'apikey']) {
      expect(logs.text()).not.toContain(secret);
    }
  });
});
