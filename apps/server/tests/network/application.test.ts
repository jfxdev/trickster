import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockProvider } from '@trickster/provider-mock';
import { releaseRef, searchQuerySchema, type Provider } from '@trickster/sdk';
import { createApplication, staticProviderLoader, type Application } from '@trickster/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixture } from '../../../../providers/mock/tests/scenarios.js';
import { captureLogs, ENV } from '../../../../tests/support/env.js';
import { sampleProvider } from '../../../../tests/support/sample-provider.js';
import { reply, startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';

const directory = mkdtempSync(join(tmpdir(), 'trickster-network-'));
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
  const path = join(directory, 'trickster.yaml');
  writeFileSync(path, `version: 1\nproviders: ${providers}\n`);
  logs = captureLogs();
  application = await createApplication({
    env: { ...process.env, ...ENV, TRICKSTER_CONFIG_FILE: path },
    loader: staticProviderLoader([mockProvider, sampleProvider(overrides)]),
    network: network.overrides,
    logDestination: logs.destination,
  });
  return application;
}

function call(id: string) {
  const entry = application.registry.require(id);
  const context = application.createContext(entry, {
    signal: new AbortController().signal,
    timeoutMs: 10_000,
  });
  return { provider: entry.provider, context };
}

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

    const { provider, context } = call('mock');
    const page = await provider.search(query, context);
    const artifact = await provider.resolve(releaseRef('mock:v1:paper-lighthouse'), context);
    const health = await provider.health(context);

    expect(page.items).toHaveLength(2);
    expect(artifact.type).toBe('magnet');
    expect(health.status).toBe('healthy');
    expect(network.received.map((request) => request.host)).toEqual([source, source, source]);
    expect(application.sources()).toEqual([
      expect.objectContaining({ providerId: 'mock', health: 'healthy' }),
      expect.objectContaining({ providerId: 'sample', health: 'disabled' }),
    ]);
  });

  it('keeps the service live and ready while a source is blocked', async () => {
    network.routes.set('files.sample.example/search', reply(403));
    await start('{ sample: { enabled: true } }');
    const { provider, context } = call('sample');
    const query = searchQuerySchema.parse({ category: 'movie', title: 'reel' });

    await expect(provider.search(query, context)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    expect(application.sources()[1]).toMatchObject({ health: 'blocked', breaker: 'open' });
    for (const url of ['/healthz', '/readyz']) {
      await expect(application.app.inject({ url })).resolves.toMatchObject({ statusCode: 200 });
    }
    expect(logs.text()).toContain('source health changed');
  });

  it('reports healthy sources when the scraper is replaced', async () => {
    logs = captureLogs();
    const path = join(directory, 'trickster.yaml');
    writeFileSync(path, 'version: 1\nproviders: { sample: { enabled: true } }\n');
    application = await createApplication({
      env: { ...ENV, TRICKSTER_CONFIG_FILE: path },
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
    const { executor } = application;
    const sample = { id: 'sample', version: '1.0.0' };
    const query = searchQuerySchema.parse({ category: 'movie', title: 'reel' });
    const options = { signal: new AbortController().signal, timeoutMs: 10_000 };
    const running = executor.search(sample, query, options);
    await expect.poll(() => network.received.length).toBe(1);

    const stopped = application.stop();
    expect(await executor.search(sample, query, options)).toMatchObject({
      error: { code: 'PROVIDER_STOPPED' },
    });
    expect(await running).toMatchObject({ ok: true });
    await stopped;
    expect(network.paths(host)).toEqual(['/first', '/second']);
  });

  it('shares one grace period between providers and network', async () => {
    network.routes.set('files.sample.example/never', () => undefined);
    await start('{ sample: { enabled: true } }', { search: () => new Promise(() => undefined) });
    const { executor, registry, createContext } = application;
    const options = { signal: new AbortController().signal, timeoutMs: 30_000 };
    const query = searchQuerySchema.parse({ category: 'movie', title: 'reel' });
    const search = executor.search({ id: 'sample', version: '1.0.0' }, query, options);
    // Not tied to a call of the executor, so only closing the network ends it.
    const context = createContext(registry.require('sample'), options);
    const request = context.scraper.fetch({ host: 'files.sample.example', path: '/never' });
    const ended = expect(request).rejects.toMatchObject({ code: 'UNAVAILABLE' });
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
    await ended;
  });

  it('finishes draining the network even when the app cannot close', async () => {
    let settled = false;
    network.routes.set('files.sample.example/slow', (_request, response) => {
      setTimeout(() => response.end('late'), 500);
    });
    await start('{ sample: { enabled: true } }');
    const failing = await createApplication({
      env: { ...process.env, ...ENV, TRICKSTER_CONFIG_FILE: join(directory, 'trickster.yaml') },
      loader: staticProviderLoader([sampleProvider()]),
      network: network.overrides,
      logDestination: captureLogs().destination,
      routes: (api, _options, done) => {
        api.addHook('onClose', () => Promise.reject(new Error('cannot close')));
        done();
      },
    });
    const context = failing.createContext(failing.registry.require('sample'), {
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    });
    const request = { host: 'files.sample.example', path: '/slow' };
    void context.scraper.fetch(request).then(() => {
      settled = true;
    });
    await expect.poll(() => network.received.length).toBe(1);

    await expect(failing.stop()).rejects.toThrow('cannot close');
    expect(settled).toBe(true);
  });
});
