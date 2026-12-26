import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockProvider } from '@trickstarr/provider-mock';
import { releaseRef, searchQuerySchema, type Provider } from '@trickstarr/sdk';
import { createApplication, staticProviderLoader, type Application } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixture } from '../../../../providers/mock/tests/scenarios.js';
import { captureLogs, ENV } from '../../../../tests/support/env.js';
import { sampleProvider } from '../../../../tests/support/sample-provider.js';
import { reply, startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-network-'));
let network: FixtureNetwork;
let application: Application;
let logs: ReturnType<typeof captureLogs>;

beforeAll(async () => {
  network = await startFixtureNetwork();
});
afterEach(async () => {
  await application.stop();
  network.reset();
});
afterAll(async () => {
  await network.close();
  rmSync(directory, { recursive: true, force: true });
});

async function start(providers: string, overrides: Partial<Provider> = {}) {
  const path = join(directory, 'trickstarr.yaml');
  writeFileSync(path, `version: 1\nproviders: ${providers}\n`);
  logs = captureLogs();
  application = await createApplication({
    env: { ...process.env, ...ENV, TRICKSTARR_CONFIG_FILE: path },
    loader: staticProviderLoader([mockProvider, sampleProvider(overrides)]),
    network: network.overrides,
    logDestination: logs.destination,
  });
  return application;
}

const SAMPLE = { id: 'sample', version: '1.0.0' };
const REEL = searchQuerySchema.parse({ category: 'movie', title: 'reel' });
const { signal } = new AbortController();

describe('providers on the shared scraper', () => {
  it('searches, resolves and probes through the real transport', async () => {
    const source = 'catalog.mock.example';
    const serve = (path: string, name: string) => {
      network.routes.set(`${source}${path}`, reply(200, fixture(name)));
    };
    serve('/v1/search', 'search-movie-page1.json');
    serve('/v1/items/paper-lighthouse', 'item-paper-lighthouse.json');
    serve('/v1/health', 'health.json');
    await start('{ mock: { enabled: true } }');
    const query = searchQuerySchema.parse({ category: 'movie', title: 'paper' });

    const { calls } = application;
    const { manifest } = mockProvider;
    const page = await calls.search(manifest, query, signal);
    const ref = releaseRef('mock:v1:paper-lighthouse');
    const artifact = await calls.resolve(manifest, ref, signal);
    const health = await calls.health(manifest, signal);

    expect(page.ok && page.value.items).toHaveLength(2);
    expect(artifact).toMatchObject({ ok: true, value: { type: 'magnet' } });
    expect(health).toMatchObject({ ok: true, value: { status: 'healthy' } });
    expect(network.received.map((request) => request.host)).toEqual([source, source, source]);
    expect(application.sources()).toEqual([
      expect.objectContaining({ providerId: 'mock', health: 'healthy' }),
      expect.objectContaining({ providerId: 'sample', health: 'disabled' }),
    ]);
  });

  it('keeps the service live and ready while a source is blocked', async () => {
    network.routes.set('files.sample.example/search', reply(403));
    await start('{ sample: { enabled: true } }');
    expect(await application.calls.search(SAMPLE, REEL, signal)).toMatchObject({
      error: { code: 'ACCESS_DENIED' },
    });
    // Noticed twice: where the request was refused, and as the outcome of the call.
    expect(application.calls.refusals(SAMPLE)).toBe(2);

    expect(application.sources()[1]).toMatchObject({ health: 'blocked', breaker: 'open' });
    for (const url of ['/healthz', '/readyz']) {
      await expect(application.app.inject({ url })).resolves.toMatchObject({ statusCode: 200 });
    }
    expect(logs.text()).toContain('source health changed');
  });

  it('reports healthy sources when the scraper is replaced', async () => {
    logs = captureLogs();
    const path = join(directory, 'trickstarr.yaml');
    writeFileSync(path, 'version: 1\nproviders: { sample: { enabled: true } }\n');
    application = await createApplication({
      env: { ...ENV, TRICKSTARR_CONFIG_FILE: path },
      loader: staticProviderLoader([sampleProvider()]),
      scrapers: { create: () => ({}) as never },
      logDestination: logs.destination,
    });
    expect(application.sources()).toEqual([
      expect.objectContaining({ providerId: 'sample', health: 'healthy' }),
    ]);
  });

  it('lets a running provider use the network until it has finished', async () => {
    network.routes.set('files.sample.example/first', (_request, response) => {
      setTimeout(() => response.end('one'), 200);
    });
    network.routes.set('files.sample.example/second', reply(200, 'two'));
    const host = 'files.sample.example';
    await start('{ sample: { enabled: true } }', {
      async search(_query, { scraper }) {
        await scraper.fetch({ host, path: '/first' });
        // By now the service is stopping.
        await scraper.fetch({ host, path: '/second' });
        return { items: [] };
      },
    });
    const { calls } = application;
    const running = calls.search(SAMPLE, REEL, signal);
    await expect.poll(() => network.received.length).toBe(1);

    const stopped = application.stop();
    expect(calls.providers()[1]).toMatchObject({ lifecycle: 'draining', active: 1 });
    expect(await calls.search(SAMPLE, REEL, signal)).toMatchObject({
      error: { code: 'UNAVAILABLE' },
    });
    expect(await running).toMatchObject({ ok: true });
    await stopped;
    expect(network.paths(host)).toEqual(['/first', '/second']);
  });

  it('ends a provider that hangs, and its request, within one grace period', async () => {
    const host = 'files.sample.example';
    network.routes.set(`${host}/never`, () => undefined);
    const ended = vi.fn();
    await start('{ sample: { enabled: true } }', {
      search: (_query, { scraper }) => {
        scraper.fetch({ host, path: '/never' }).catch(ended);
        return new Promise(() => undefined);
      },
    });
    const search = application.calls.search(SAMPLE, REEL, signal);
    await expect.poll(() => network.received.length).toBe(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const stopped = vi.fn();
      void application.stop().then(stopped);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await search).toMatchObject({ error: { code: 'PROVIDER_STOPPED' } });
      await vi.advanceTimersByTimeAsync(100);
      await expect.poll(() => stopped.mock.calls.length, { timeout: 2000 }).toBe(1);
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('finishes draining the network even when the app cannot close', async () => {
    network.routes.set('files.sample.example/slow', (_request, response) => {
      setTimeout(() => response.end('late'), 500);
    });
    await start('{ sample: { enabled: true } }');
    const failing = await createApplication({
      env: { ...process.env, ...ENV, TRICKSTARR_CONFIG_FILE: join(directory, 'trickstarr.yaml') },
      loader: staticProviderLoader([
        sampleProvider({
          async search(_query, { scraper }) {
            await scraper.fetch({ host: 'files.sample.example', path: '/slow' });
            return { items: [] };
          },
        }),
      ]),
      network: network.overrides,
      logDestination: captureLogs().destination,
      routes: (api, _options, done) => {
        api.addHook('onClose', () => Promise.reject(new Error('cannot close')));
        done();
      },
    });
    const search = failing.calls.search(SAMPLE, REEL, signal);
    await expect.poll(() => network.received.length).toBe(1);

    await expect(failing.stop()).rejects.toThrow('cannot close');
    expect(await search).toMatchObject({ ok: true });
  });
});
