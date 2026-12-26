import { connect } from 'node:net';
import { once } from 'node:events';
import { ProviderError } from '@trickstarr/sdk';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEY } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { createApiHarness, KEY, type FakeSource } from '../support/api.js';
import { fakeMagnet, fakeTorrent } from '../support/resolution.js';
import { hashOf, INFO, torrentOf } from '../support/torrent.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

interface Item {
  readonly id: string;
  readonly guid: string;
  readonly identity: object;
  readonly alternatives: readonly Item[];
}
interface Found {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

const MOVIE = { query: { category: 'movie', title: 'reel' } };
const REF = 'one:secret-reference';
const release = fakeRelease(REF, {
  metadata: {
    name: 'Reel',
    description: 'Synthetic',
    bio: null,
    releaseDate: '2021-03-04',
    attributes: { year: 2021, 'one.shelf': { row: [1, null, true] } },
  },
  infoHash: 'a'.repeat(40),
  sizeBytes: 5_000_000_000,
  seeders: 7,
  provenance: { name: 'source', 'attributes.year': 'inferred' },
});
const one: FakeSource = { id: 'one', find: () => ({ items: [release] }) };

describe('POST /api/v1/search', () => {
  it('publishes exactly the documented fields', async () => {
    const { post } = await start({ sources: [one] });
    const response = await post('/api/v1/search', MOVIE);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      items: [
        {
          guid: expect.stringMatching(/^[\w-]{43}$/) as string,
          id: expect.any(String) as string,
          provider: { id: 'one', version: '1.0.0' },
          category: 'movie',
          metadata: {
            name: 'Reel',
            description: 'Synthetic',
            bio: null,
            releaseDate: '2021-03-04',
            attributes: { year: 2021, 'one.shelf': { row: [1, null, true] } },
          },
          infoHash: 'a'.repeat(40),
          sizeBytes: 5_000_000_000,
          seeders: 7,
          provenance: { name: 'source', 'attributes.year': 'inferred' },
          identity: { status: 'declared', infoHash: 'a'.repeat(40) },
          stale: false,
          relevance: {
            score: expect.any(Number) as number,
            signals: expect.any(Object) as object,
          },
          alternatives: [],
        },
      ],
      nextCursor: null,
      providers: [
        {
          provider: { id: 'one', version: '1.0.0' },
          status: 'ok',
          error: null,
          releases: 1,
          hasMore: false,
          truncated: null,
        },
      ],
      partial: false,
      stale: false,
    });
    expect(response.body).not.toContain('secret-reference');
  });

  it('keeps alternatives and says which identity was verified', async () => {
    const bytes = torrentOf(INFO.v1);
    const source = (id: string): FakeSource => ({
      id,
      find: () => ({
        items: [{ ...release, ref: `${id}:secret-reference`, infoHash: null }],
      }),
      get: () => fakeTorrent(bytes),
    });
    const { post } = await start({ sources: [source('one'), source('two')] });
    const before = (await post('/api/v1/search', MOVIE)).json<Found>();
    for (const { id } of before.items) {
      expect((await post(`/api/v1/releases/${id}/resolve`)).statusCode).toBe(200);
    }

    const response = await post('/api/v1/search', MOVIE);
    const { items } = response.json<Found>();
    const infoHash = hashOf('sha1', INFO.v1);
    const identity = {
      status: 'verified',
      infoHash,
      infoHashes: { v1: infoHash, v2: null },
      basis: 'torrent',
      verifiedAt: expect.stringMatching(/^2\d{3}-.*Z$/) as string,
    };
    expect(items).toMatchObject([{ identity, alternatives: [{ identity }] }]);
    expect(response.body).not.toContain('secret-reference');
    // Verification, merging and new IDs have changed no GUID.
    expect([items[0]?.guid, items[0]?.alternatives[0]?.guid].sort()).toEqual(
      before.items.map(({ guid }) => guid).sort(),
    );
    expect(new Set([...before.items, ...items].map(({ id }) => id)).size).toBe(3);
  });

  it('reports providers that fail beside the results of the others', async () => {
    const { post } = await start({
      sources: [
        one,
        {
          id: 'two',
          find: () => {
            throw new ProviderError('RATE_LIMITED', 'raw upstream text', {
              retry: { retryAfterMs: 5000 },
            });
          },
        },
      ],
    });
    const response = await post('/api/v1/search', MOVIE);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      partial: true,
      items: [{ provider: { id: 'one' } }],
      providers: [
        { status: 'ok' },
        { status: 'failed', error: { code: 'RATE_LIMITED', retryAfterMs: 5000 } },
      ],
    });
  });

  it('goes through the pages with a cursor, which fits no other query', async () => {
    const { post } = await start({
      sources: [
        {
          id: 'one',
          capabilities: {
            transports: ['http'],
            pagination: { mode: 'cursor', maxPageSize: 2 },
            searchFields: [],
          },
          find: ({ cursor }) =>
            cursor === null
              ? { items: ['a', 'b'].map((ref) => fakeRelease(ref)), nextCursor: 'secret-reference' }
              : { items: [fakeRelease('c')] },
        },
      ],
    });
    const query = { ...MOVIE.query, pageSize: 2 };
    const first = await post('/api/v1/search', { query });
    const { nextCursor: cursor } = first.json<Found>();
    expect(first.body).not.toContain('secret-reference');
    const second = await post('/api/v1/search', { query, cursor });
    expect(second.json()).toMatchObject({ items: [{ metadata: { name: 'c' } }], nextCursor: null });

    const other = await post('/api/v1/search', { query: { ...query, title: 'other' }, cursor });
    expect(other.statusCode).toBe(400);
    expect(other.json()).toMatchObject({ error: { code: 'CURSOR_MISMATCH' } });
    const unknown = await post('/api/v1/search', { query, cursor: 'made-up' });
    expect(unknown.json()).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
  });

  it.each([
    ['no body', undefined, []],
    ['a list', [], ['body: type']],
    ['an unknown field', { ...MOVIE, 'hunter2-field': 1 }, ['body: additionalProperties']],
    ['a wrong type', { query: { category: 'movie', title: 7 } }, ['body/query/title: type']],
    [
      'an oversized title',
      { query: { category: 'movie', title: 'x'.repeat(401) } },
      ['body/query/title: maxLength'],
    ],
    [
      'an oversized page',
      { query: { category: 'movie', title: 'hunter2', pageSize: 101 } },
      ['body/query/pageSize: maximum'],
    ],
    [
      'an unknown category',
      { query: { category: 'hunter2', title: 'x' } },
      ['body/query/category: enum'],
    ],
    [
      'an oversized cursor',
      { ...MOVIE, cursor: 'x'.repeat(1_048_577) },
      ['body/cursor: maxLength'],
    ],
  ])('refuses %s without repeating values', async (_name, body, details) => {
    const { post } = await start({ sources: [one] });
    const response = await post('/api/v1/search', body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
    if (details.length > 0) expect(response.json()).toMatchObject({ error: { details } });
    expect(response.body).not.toContain('hunter2');
  });

  it('leaves the rules that depend on the category to the application', async () => {
    const { post } = await start({ sources: [one] });
    const season = await post('/api/v1/search', { query: { ...MOVIE.query, season: 1 } });
    expect(season.statusCode).toBe(400);
    expect(season.json()).toMatchObject({ error: { code: 'INVALID_QUERY' } });
    const provider = await post('/api/v1/search', { ...MOVIE, providers: ['hunter2'] });
    expect(provider.statusCode).toBe(400);
    expect(provider.json()).toMatchObject({ error: { code: 'UNKNOWN_PROVIDER' } });
  });

  it('answers 503 with Retry-After when too many searches run', async () => {
    let entered = 0;
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const { post } = await start({
      sources: [
        {
          id: 'one',
          find: async () => {
            entered += 1;
            await gate;
            return { items: [] };
          },
        },
      ],
      settings: { search: { maxSearches: 1 } },
    });
    const first = post('/api/v1/search', MOVIE);
    await vi.waitUntil(() => entered === 1);
    const second = await post('/api/v1/search', { query: { category: 'movie', title: 'other' } });
    expect(second.statusCode).toBe(503);
    expect(second.headers['retry-after']).toBe('1');
    expect(second.json()).toMatchObject({ error: { code: 'OVERLOADED', retryAfterMs: 1000 } });
    finish();
    expect((await first).statusCode).toBe(200);
  });
});

describe('a client that goes away', () => {
  it('ends the search it was waiting for, and gives back its place', async () => {
    const signals: AbortSignal[] = [];
    const { application } = await start({
      sources: [
        {
          id: 'one',
          find: (_query, { signal }) => {
            signals.push(signal);
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(new ProviderError('CANCELLED', 'Cancelled'));
              });
            });
          },
        },
      ],
      settings: { api: { maxConcurrentRequests: 1 } },
    });
    const { hostname, port } = new URL(await application.start());
    const body = JSON.stringify(MOVIE);
    const socket = connect(Number(port), hostname);
    await once(socket, 'connect');
    socket.write(
      `POST /api/v1/search HTTP/1.1\r\nHost: x\r\nX-API-Key: ${API_KEY}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`,
    );
    await vi.waitUntil(() => signals.length === 1);
    // The body has been read completely, and that alone must not count as leaving.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(signals[0]?.aborted).toBe(false);

    const providers = `http://${hostname}:${port}/api/v1/providers`;
    expect((await fetch(providers, { headers: KEY })).status).toBe(503);
    socket.destroy();
    await vi.waitUntil(() => signals[0]?.aborted === true);
    await vi.waitUntil(async () => (await fetch(providers, { headers: KEY })).status === 200);
  });
});

describe('POST /api/v1/releases/{id}/resolve', () => {
  async function found(source: Partial<FakeSource> = {}, clock = { now: () => Date.now() }) {
    const started = await start({ sources: [{ ...one, ...source }], clock });
    const { items } = (await started.post('/api/v1/search', MOVIE)).json<Found>();
    const id = items[0]?.id ?? '';
    return { ...started, id, resolve: () => started.post(`/api/v1/releases/${id}/resolve`) };
  }

  it('returns a magnet link, uncached and unlogged', async () => {
    const uri = `magnet:?xt=urn:btih:${'a'.repeat(40)}&tr=https%3A%2F%2Ftracker.example%2Fhunter2`;
    const { resolve, logs, id } = await found({
      get: () => fakeMagnet({ uri, expiresAt: Date.UTC(2100, 0, 1) }),
    });
    const response = await resolve();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      provider: { id: 'one', version: '1.0.0' },
      artifact: { type: 'magnet', uri, expiresAt: '2100-01-01T00:00:00.000Z' },
      identity: { status: 'declared' },
      infoHashes: { v1: 'a'.repeat(40), v2: null },
      searchMetadata: 'merged',
    });
    expect(response.body).not.toContain('secret-reference');
    for (const secret of ['hunter2', id, 'secret-reference', API_KEY, 'magnet:']) {
      expect(logs.text()).not.toContain(secret);
    }
    expect(logs.text()).toContain('"route":"/api/v1/releases/:id/resolve"');
  });

  it('returns torrent metadata as base64', async () => {
    const bytes = torrentOf(INFO.v2);
    const { resolve, logs } = await found({
      find: () => ({ items: [{ ...release, infoHash: null }] }),
      get: () => fakeTorrent(bytes),
    });
    const response = await resolve();
    const { artifact } = response.json<{ artifact: { contentBase64: string } }>();
    expect(Buffer.from(artifact.contentBase64, 'base64').equals(bytes)).toBe(true);
    expect(response.json()).toMatchObject({
      artifact: { type: 'torrent', sizeBytes: bytes.length },
      identity: { status: 'verified', basis: 'torrent' },
      infoHashes: { v2: hashOf('sha256', INFO.v2) },
    });
    expect(logs.text()).not.toContain('hunter2');
  });

  it('answers 410 once the ID has expired', async () => {
    let now = Date.now();
    const { resolve } = await found({}, { now: () => now });
    now += 7 * 24 * 3_600_000;
    const response = await resolve();
    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({ error: { code: 'EXPIRED_REFERENCE' } });
  });

  it.each([
    ['NOT_FOUND', 404],
    ['ACCESS_DENIED', 502],
    ['CHALLENGE_REQUIRED', 502],
    ['PARSE_FAILED', 502],
    ['UNAVAILABLE', 503],
    ['TIMEOUT', 504],
  ] as const)('maps %s of a source to %i and hides its text', async (code, status) => {
    const { resolve } = await found({
      get: () => {
        throw new ProviderError(code, 'raw hunter2 text');
      },
    });
    const response = await resolve();
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code, provider: { id: 'one' } } });
    expect(response.body).not.toContain('hunter2');
  });

  it('refuses what is no ID: raw references, GUIDs, anything too long', async () => {
    const { post } = await start({ sources: [one] });
    const { items } = (await post('/api/v1/search', MOVIE)).json<Found>();
    for (const id of [REF, items[0]?.guid ?? '', 'x'.repeat(5000)]) {
      const response = await post(`/api/v1/releases/${encodeURIComponent(id)}/resolve`);
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
      expect(response.body).not.toContain(id);
    }
  });
});

describe('GET /api/v1/providers', () => {
  it('lists capabilities and state, but no internals', async () => {
    const { get } = await start({
      sources: [
        one,
        {
          id: 'two',
          enabled: false,
          categories: ['series', 'game'],
          deprecation: { since: '2026-01-01', message: 'Use one', replacementId: 'one' },
        },
      ],
    });
    const response = await get('/api/v1/providers');
    expect(response.json()).toEqual({
      providers: [
        {
          id: 'one',
          version: '1.0.0',
          categories: ['movie'],
          searchFields: [],
          pagination: { mode: 'none', maxPageSize: null },
          lifecycle: 'ready',
          health: 'healthy',
          retryAfterMs: null,
          deprecation: null,
        },
        expect.objectContaining({
          id: 'two',
          lifecycle: 'disabled',
          health: 'disabled',
          deprecation: {
            since: '2026-01-01',
            message: 'Use one',
            removalDate: null,
            replacementId: 'one',
          },
        }),
      ],
    });
    // Hosts, configuration and paths are the operator's business.
    expect(response.body).not.toMatch(/allowedHosts|files\.sample|config|path/i);
  });
});
