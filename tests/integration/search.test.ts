import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockProvider } from '@trickstarr/provider-mock';
import { createFixtureScraper } from '@trickstarr/provider-testing';
import { ProviderError, releaseSchema } from '@trickstarr/sdk';
import { createApplication, staticProviderLoader, type Application } from '@trickstarr/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startFakeRedis } from '../../apps/server/tests/support/fake-redis.js';
import { scenarios } from '../../providers/mock/tests/scenarios.js';
import { captureLogs, ENV } from '../support/env.js';
import { sampleProvider, sampleScenarios } from '../support/sample-provider.js';

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-search-'));
const running: Application[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((application) => application.stop()));
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const PROVIDERS = `
providers:
  mock: { enabled: true, config: { maxResults: 2 } }
  sample: { enabled: true, priority: 1 }
`;

/** The whole service; only the network is replaced. */
async function start({ yaml = PROVIDERS, env = {}, sampleFails = false } = {}) {
  const path = join(directory, 'trickstarr.yaml');
  writeFileSync(path, `version: 1\n${yaml}`);
  const logs = captureLogs();
  const requests: string[] = [];
  const application = await createApplication({
    env: { ...ENV, TRICKSTARR_CONFIG_FILE: path, ...env },
    loader: staticProviderLoader([mockProvider, sampleProvider()]),
    scrapers: {
      create: (manifest, { signal }) => {
        requests.push(manifest.id);
        const mock = manifest.id === 'mock';
        return createFixtureScraper({
          manifest,
          signal,
          routes: ['search', 'resolve'].flatMap(
            (name) => (mock ? scenarios : sampleScenarios)[name as 'search' | 'resolve'].routes,
          ),
          ...(!mock && sampleFails
            ? { failWith: new ProviderError('CHALLENGE_REQUIRED', 'private detail') }
            : {}),
        });
      },
    },
    logDestination: logs.destination,
  });
  running.push(application);
  const search = (cursor?: string, title = 'paper') =>
    application.search.search(
      {
        query: { category: 'movie', title, pageSize: 2 },
        ...(cursor === undefined ? {} : { cursor }),
      },
      { signal: new AbortController().signal },
    );
  return { application, logs, requests, search };
}

const names = (response: Awaited<ReturnType<Application['search']['search']>>) =>
  response.items.map(({ release }) => release.metadata.name);

describe('a search through the whole service', () => {
  it('merges registered providers into canonical releases, page by page', async () => {
    const { application, search } = await start();
    const first = await search();
    // `sample` has the higher priority and comes first in the merge, but its title does not match.
    expect(names(first)).toEqual(['The Paper Lighthouse', 'Sample Reel']);
    expect(first.items[0]?.relevance.signals.title).toBeGreaterThan(0.6);
    for (const { release } of first.items) {
      expect(releaseSchema.parse(release)).toEqual(release);
      expect(release.id).toMatch(/^[\w-]+$/);
    }
    const second = await search(first.nextCursor);
    expect(names(second)[0]).toBe('Harbor of Clocks');
    expect(second.providers.map(({ provider }) => provider.id)).toEqual(['mock']);
    expect(application.counters.snapshot().counts).toMatchObject({
      'search/first/complete': 1,
      'cache/search/mock/hit': 1,
      'ranking/movie': 2,
    });
  });

  it('returns the rest when a source asks for a challenge', async () => {
    const { search, logs } = await start({ sampleFails: true });
    const response = await search();
    expect(names(response)).toEqual(['The Paper Lighthouse', 'Harbor of Clocks']);
    expect(response.providers[0]).toMatchObject({
      status: 'failed',
      error: { code: 'CHALLENGE_REQUIRED' },
      hasMore: false,
    });
    expect(JSON.stringify(response)).not.toContain('private detail');
    expect(logs.text()).not.toContain('paper');
  });

  it('continues after a restart unless the key or the configuration has changed', async () => {
    const { nextCursor } = await (await start()).search();
    const second = await (await start()).search(nextCursor);
    expect(names(second)[0]).toBe('Harbor of Clocks');

    const rotated = await start({
      env: { TRICKSTARR_API_KEY: `${ENV['TRICKSTARR_API_KEY'] ?? ''}9` },
    });
    await expect(rotated.search(nextCursor)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    const reweighted = await start({
      yaml: `${PROVIDERS}\nranking: { weights: { priority: 0 } }`,
    });
    await expect(reweighted.search(nextCursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    const reconfigured = await start({ yaml: PROVIDERS.replace('maxResults: 2', 'maxResults: 3') });
    await expect(reconfigured.search(nextCursor)).rejects.toMatchObject({
      code: 'CURSOR_MISMATCH',
    });
  });

  it('probes a provider and remembers the answer', async () => {
    const { application } = await start();
    const { signal } = new AbortController();
    const [first, second] = [
      await application.health.check('sample', signal),
      await application.health.check('sample', signal),
    ];
    expect([first, second]).toMatchObject([{ origin: 'source' }, { origin: 'cache' }]);
  });

  it('refuses searches once it is stopping', async () => {
    const { application, search } = await start();
    await application.stop();
    running.splice(0);
    await expect(search()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('with Redis', () => {
  const connected = async (logs: ReturnType<typeof captureLogs>) => {
    await vi.waitFor(() => {
      expect(logs.text()).toContain('redis cache connected');
    });
  };

  it('uses no page of an earlier run, and shows Redis neither queries nor results', async () => {
    const redis = await startFakeRedis();
    const env = { TRICKSTARR_REDIS_URL: redis.url };
    const before = await start({ env });
    await connected(before.logs);
    const expected = names(await before.search());
    expect(before.requests.sort()).toEqual(['mock', 'sample']);

    // Another run may have been refused access while Redis was out of reach, and nobody could tell.
    const after = await start({ env });
    await connected(after.logs);
    expect(names(await after.search())).toEqual(expected);
    expect(after.requests.sort()).toEqual(['mock', 'sample']);

    // Only what is known to be harmless leaves the process, and none of it can be read.
    const entries = [...redis.values];
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, value] of entries) {
      expect(key).toMatch(
        /^trickstarr:[\w-]{12}\.1\.0:search:1:(?:mock:0\.2\.0|sample:1\.0\.0):0:[\w-]{43}$/,
      );
      expect(value).toMatch(/^[\w-]+$/);
      expect(Buffer.from(value, 'base64url').toString('latin1')).not.toMatch(/Reel|Lighthouse/);
    }
    expect(new Set(entries.map(([key]) => key.split(':')[1])).size).toBe(2);
    expect(before.logs.text() + after.logs.text()).not.toContain('hunter2');
    await redis.stop();
  });

  it('never sees an artifact or anything about a resolution', async () => {
    const redis = await startFakeRedis();
    const { application, logs, search } = await start({ env: { TRICKSTARR_REDIS_URL: redis.url } });
    await connected(logs);
    const { items } = await search();
    const before = new Map(redis.values);
    for (const { release } of items) {
      const outcome = await application.resolution.resolve(release.id, {
        signal: new AbortController().signal,
      });
      expect(outcome.ok).toBe(true);
    }
    expect(new Map(redis.values)).toEqual(before);
    await redis.stop();
  });

  it('keeps probes to itself', async () => {
    const redis = await startFakeRedis();
    const { application, logs } = await start({ env: { TRICKSTARR_REDIS_URL: redis.url } });
    await connected(logs);
    await application.health.check('sample', new AbortController().signal);
    expect(redis.values.size).toBe(0);
    await redis.stop();
  });

  it.each<[string, PropertyDescriptor]>([
    [
      'be built',
      {
        get: () => {
          throw new Error('broken routes');
        },
      },
    ],
    [
      'get ready',
      {
        value: (_app: unknown, _options: unknown, done: (error: Error) => void) => {
          done(new Error('broken routes'));
        },
      },
    ],
  ])('leaves no connection behind when the application cannot %s', async (_step, routes) => {
    const redis = await startFakeRedis();
    const options = {
      env: { ...ENV, TRICKSTARR_REDIS_URL: redis.url },
      loader: staticProviderLoader([]),
      logDestination: captureLogs().destination,
    };
    const starting = createApplication(Object.defineProperty(options, 'routes', routes));
    await expect(starting).rejects.toThrow('broken routes');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(redis.connections()).toBe(0);
    await redis.stop();
  });

  it('keeps searching and caching when Redis goes away', async () => {
    const redis = await startFakeRedis();
    const { search, logs, requests, application } = await start({
      env: { TRICKSTARR_REDIS_URL: redis.url },
    });
    await connected(logs);
    await redis.stop();
    await vi.waitFor(() => {
      expect(logs.text()).toContain('redis is unavailable');
    });
    await expect(search()).resolves.toMatchObject({ partial: false });
    await expect(search()).resolves.toMatchObject({ partial: false });
    expect(requests).toHaveLength(2);
    expect(
      application.counters.snapshot().counts['shared-cache-unavailable'],
    ).toBeGreaterThanOrEqual(2);
  });
});
