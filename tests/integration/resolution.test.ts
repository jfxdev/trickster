import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockProvider } from '@trickstarr/provider-mock';
import {
  artifactSchema,
  ProviderError,
  releaseSchema,
  searchPageSchema,
  type Clock,
  type Provider,
  type ReleaseCandidateInput,
} from '@trickstarr/sdk';
import {
  createApplication,
  staticProviderLoader,
  type Application,
  type SearchResponse,
} from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  reply,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../../apps/server/tests/support/fixture-network.js';
import { hashOf, INFO, torrentOf } from '../../apps/server/tests/support/torrent.js';
import { fixture } from '../../providers/mock/tests/scenarios.js';
import { captureLogs, ENV } from '../support/env.js';
import { fakeRelease } from '../support/fake-executor.js';
import { SAMPLE_HOST, sampleManifest, sampleProvider } from '../support/sample-provider.js';

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-resolution-'));
const running: Application[] = [];
let network: FixtureNetwork;

beforeAll(async () => {
  network = await startFixtureNetwork();
});
afterEach(async () => {
  await Promise.all(running.splice(0).map((application) => application.stop()));
  network.reset();
});
afterAll(async () => {
  await network.close();
  rmSync(directory, { recursive: true, force: true });
});

const HASH = hashOf('sha1', INFO.v1);
const FILE = `${SAMPLE_HOST}/reel.torrent`;

/** Finds one release and resolves it to the torrent metadata its source serves. */
function torrentProvider(
  id: string,
  release: Partial<ReleaseCandidateInput> = {},
  version = '1.0.0',
): Provider {
  return sampleProvider({
    manifest: sampleManifest({ id, version }),
    search: () =>
      Promise.resolve(searchPageSchema.parse({ items: [fakeRelease(`${id}:secret`, release)] })),
    resolve: async (ref, { scraper }) => {
      if (ref !== `${id}:secret`) throw new ProviderError('INVALID_REFERENCE', 'Unknown');
      const { status, body } = await scraper.fetch({ host: SAMPLE_HOST, path: '/reel.torrent' });
      if (status !== 200) throw new ProviderError('NOT_FOUND', 'Gone');
      return artifactSchema.parse({
        type: 'torrent',
        bytes: body,
        category: 'movie',
        metadata: { name: 'Reel', description: null, bio: null, releaseDate: null },
        infoHash: null,
        expiresAt: null,
      });
    },
  });
}

async function start(
  providers: readonly Provider[],
  {
    env = {},
    yaml = '',
    enabled = true,
    clock,
  }: { env?: object; yaml?: string; enabled?: boolean; clock?: Clock } = {},
) {
  const path = join(directory, 'trickstarr.yaml');
  const settings = Object.fromEntries(providers.map((p) => [p.manifest.id, { enabled }]));
  writeFileSync(path, `version: 1\nproviders: ${JSON.stringify(settings)}\n${yaml}`);
  const logs = captureLogs();
  const application = await createApplication({
    env: {
      ...process.env,
      ...ENV,
      TRICKSTARR_LOG_LEVEL: 'debug',
      TRICKSTARR_CONFIG_FILE: path,
      ...env,
    },
    loader: staticProviderLoader(providers),
    network: network.overrides,
    ...(clock === undefined ? {} : { clock }),
    logDestination: logs.destination,
  });
  running.push(application);
  const { signal } = new AbortController();
  return {
    application,
    logs,
    search: (pageSize = 25) =>
      application.search.search(
        { query: { category: 'movie', title: 'paper', pageSize } },
        { signal },
      ),
    resolve: (id: string) => application.resolution.resolve(id, { signal }),
  };
}

const idOf = ({ items }: SearchResponse, index = 0) => items[index]?.release.id ?? '';
const failed = (code: string) => ({ ok: false, error: { code } });

describe('from a search to an artifact', () => {
  it('resolves a magnet link of the synthetic provider and keeps its metadata', async () => {
    const host = 'catalog.mock.example';
    network.routes.set(`${host}/v1/search`, reply(200, fixture('search-movie-page1.json')));
    network.routes.set(
      `${host}/v1/items/paper-lighthouse`,
      reply(200, fixture('item-paper-lighthouse.json')),
    );
    const { search, resolve } = await start([mockProvider]);
    const { items } = await search();
    const [first] = items;
    expect(releaseSchema.parse(first?.release)).toEqual(first?.release);

    const outcome = await resolve(first?.release.id ?? '');
    const infoHash = `${'0'.repeat(39)}1`;
    expect(outcome).toMatchObject({
      ok: true,
      value: {
        provider: { id: 'mock', version: mockProvider.manifest.version },
        identity: { status: 'declared', infoHash },
        artifact: {
          uri: `magnet:?xt=urn:btih:${infoHash}&dn=The%20Paper%20Lighthouse`,
          metadata: first?.release.metadata,
        },
        conflicts: [],
      },
    });
    if (outcome.ok)
      expect(artifactSchema.parse(outcome.value.artifact)).toEqual(outcome.value.artifact);
    // A magnet link verifies nothing, so the next search says the same as the first one.
    expect((await search()).items[0]?.identity).toEqual({ status: 'declared', infoHash });
  });

  it('verifies torrent metadata, which lets later searches merge equal releases', async () => {
    network.routes.set(FILE, reply(200, torrentOf(INFO.v1)));
    const described = (description: string) => ({
      metadata: { name: 'Reel', description, bio: null, releaseDate: null },
    });
    const providers = [
      torrentProvider('first', { ...described('One'), infoHash: HASH }),
      torrentProvider('second', described('Two')),
      torrentProvider('third', { ...described('Three'), infoHash: HASH }),
    ];
    const { search, resolve, application, logs } = await start(providers);
    const before = await search();
    expect(before.items).toHaveLength(3);
    for (const [index, description] of ['One', 'Two'].entries()) {
      expect(await resolve(idOf(before, index))).toMatchObject({
        value: {
          identity: { status: 'verified', infoHash: HASH, basis: 'torrent' },
          artifact: { type: 'torrent', metadata: { description } },
        },
      });
    }

    const { items } = await search();
    // The third one declares the same hash, but nobody has checked it.
    expect(items.map(({ provider, identity }) => [provider.id, identity.status])).toEqual([
      ['first', 'verified'],
      ['third', 'declared'],
    ]);
    expect(items[0]?.alternatives.map(({ provider }) => provider.id)).toEqual(['second']);

    const { counts } = application.counters.snapshot();
    expect(counts).toMatchObject({ 'resolution/verified': 2 });
    const written = JSON.stringify(counts) + logs.text();
    for (const secret of [':secret', 'hunter2', HASH, idOf(before)]) {
      expect(written).not.toContain(secret);
    }
  });

  it('refuses torrent metadata that is not what the source declared', async () => {
    network.routes.set(FILE, reply(200, torrentOf(INFO.v1)));
    const { search, resolve, logs } = await start([
      torrentProvider('first', { infoHash: 'd'.repeat(40) }),
    ]);
    expect(await resolve(idOf(await search()))).toMatchObject(failed('IDENTITY_MISMATCH'));
    expect(logs.text()).toContain('IDENTITY_MISMATCH');
    expect((await search()).items[0]?.identity.status).toBe('declared');
  });

  it('follows no redirect to a host that the provider has not declared', async () => {
    network.routes.set(FILE, reply(302, '', { location: 'https://other.fixture.example/x' }));
    const { search, resolve } = await start([torrentProvider('first')]);
    expect(await resolve(idOf(await search()))).toMatchObject(failed('ACCESS_DENIED'));
    expect(network.paths('other.fixture.example')).toEqual([]);
  });

  it('reports a challenge, and does not ask again during the cooldown', async () => {
    network.routes.set(FILE, reply(403, '', { 'cf-mitigated': 'challenge' }));
    const { search, resolve } = await start([torrentProvider('first')]);
    const id = idOf(await search());
    expect(await resolve(id)).toMatchObject(failed('CHALLENGE_REQUIRED'));
    expect(await resolve(id)).toMatchObject(failed('CHALLENGE_REQUIRED'));
    expect(network.received).toHaveLength(1);
  });
});

describe('references', () => {
  it('survive a restart, but neither a new key nor another version nor removal', async () => {
    network.routes.set(FILE, reply(200, torrentOf(INFO.v1)));
    const first = torrentProvider('first');
    const { search } = await start([first]);
    const id = idOf(await search());

    expect(await (await start([first])).resolve(id)).toMatchObject({ ok: true });
    const { received } = network;
    received.length = 0;
    const changed = [
      await start([first], { env: { TRICKSTARR_API_KEY: `${ENV['TRICKSTARR_API_KEY'] ?? ''}9` } }),
      await start([torrentProvider('first', {}, '1.0.1')]),
      await start([torrentProvider('second')]),
      await start([first], { enabled: false }),
    ];
    const outcomes = await Promise.all(changed.map(({ resolve }) => resolve(id)));
    expect(outcomes).toMatchObject(
      ['INVALID_REFERENCE', 'VERSION_MISMATCH', 'UNKNOWN_PROVIDER', 'PROVIDER_DISABLED'].map(
        failed,
      ),
    );
    expect(received).toEqual([]);
  });

  it('are neither cursors nor anything a client could make up', async () => {
    const host = 'catalog.mock.example';
    network.routes.set(`${host}/v1/search`, reply(200, fixture('search-movie-page1.json')));
    const { application, search, resolve } = await start([mockProvider]);
    const found = await search(1);
    expect(found.nextCursor).toBeDefined();
    for (const id of [found.nextCursor ?? '', 'mock:v1:paper-lighthouse', 'https://a.example/x']) {
      expect(await resolve(id)).toMatchObject(failed('INVALID_REFERENCE'));
    }
    await expect(
      application.search.search(
        { query: { category: 'movie', title: 'paper', pageSize: 1 }, cursor: idOf(found) },
        { signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  });

  it('expire after the configured time', async () => {
    let now = Date.now();
    const { search, resolve } = await start([torrentProvider('first')], {
      yaml: 'resolution: { referenceTtlSeconds: 60 }\n',
      clock: { now: () => now },
    });
    const id = idOf(await search());
    now += 60_000;
    expect(await resolve(id)).toMatchObject(failed('EXPIRED_REFERENCE'));
  });

  it('are refused once the service is stopping', async () => {
    const { application, search, resolve } = await start([torrentProvider('first')]);
    const id = idOf(await search());
    await application.stop();
    running.splice(0);
    expect(await resolve(id)).toMatchObject(failed('UNAVAILABLE'));
  });
});
