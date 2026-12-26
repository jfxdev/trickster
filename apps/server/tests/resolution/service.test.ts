import {
  ProviderError,
  releaseCandidateSchema,
  releaseRef,
  searchQuerySchema,
} from '@trickstarr/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  after,
  fakeRelease,
  hang,
  untilEnded,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';
import { createResolutionHarness, fakeMagnet, fakeTorrent, HASH } from '../support/resolution.js';
import { hashOf, INFO, torrentOf } from '../support/torrent.js';

const SAMPLE = { id: 'sample', version: '1.0.0' };
const REF = releaseRef('r1');
const V1 = hashOf('sha1', INFO.v1);
const OTHER = 'f'.repeat(40);

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

const resolving = (resolve: FakeProvider['resolve'], more: FakeProvider = {}): FakeProvider => ({
  ...more,
  ...(resolve !== undefined && { resolve }),
});
const magnet = (overrides: Parameters<typeof fakeMagnet>[0] = {}) =>
  createResolutionHarness([resolving(() => fakeMagnet(overrides))]);
const torrent = (info: object = INFO.v1, overrides = {}) =>
  createResolutionHarness([resolving(() => fakeTorrent(torrentOf(info as never), overrides))]);
const codeOf = (outcome: { ok: boolean; error?: { code: string } }) =>
  outcome.ok ? 'ok' : outcome.error?.code;

describe('identity', () => {
  it('takes a magnet link for a declaration, however valid it is', async () => {
    const { resolve, publish, identities, counts } = magnet({ infoHash: HASH });
    const outcome = await resolve(publish('r1', { infoHash: HASH }));
    expect(outcome).toMatchObject({
      ok: true,
      value: {
        provider: SAMPLE,
        artifact: { type: 'magnet', uri: `magnet:?xt=urn:btih:${HASH}`, infoHash: HASH },
        identity: { status: 'declared', infoHash: HASH },
        infoHashes: { v1: HASH, v2: null },
      },
    });
    expect(identities.find(SAMPLE, REF)).toBeUndefined();
    expect(counts()).toMatchObject({
      'resolution/declared': 1,
      'provider-call/resolve/sample/ok': 1,
    });
  });

  it('verifies torrent metadata by computing its hash, and tells the ledger', async () => {
    const { resolve, publish, identities } = torrent();
    expect(await resolve(publish('r1'))).toMatchObject({
      value: {
        // What nobody declared is not passed off as a declaration.
        artifact: { type: 'torrent', infoHash: null },
        identity: { status: 'verified', infoHash: V1, basis: 'torrent' },
        infoHashes: { v1: V1, v2: null },
      },
    });
    expect(identities.find(SAMPLE, REF)).toMatchObject({
      infoHash: V1,
      infoHashes: { v1: V1, v2: null },
      basis: 'torrent',
      verifiedAt: Date.now(),
    });
    expect(identities.find(SAMPLE, releaseRef('r2'))).toBeUndefined();
  });

  it('knows both hashes of a hybrid, and accepts either as declared', async () => {
    const v1 = hashOf('sha1', INFO.hybrid);
    const v2 = hashOf('sha256', INFO.hybrid);
    for (const infoHash of [v1, v2]) {
      const { resolve, publish, identities } = torrent(INFO.hybrid);
      expect(await resolve(publish('r1', { infoHash }))).toMatchObject({
        value: {
          // Always goes by the same one, whichever the source named.
          identity: { status: 'verified', infoHash: v1, infoHashes: { v1, v2 } },
          infoHashes: { v1, v2 },
          artifact: { infoHash },
        },
      });
      expect(identities.find(SAMPLE, REF)?.infoHashes).toEqual({ v1, v2 });
    }
    const { resolve, publish } = torrent(INFO.v2);
    expect(await resolve(publish('r1'))).toMatchObject({
      value: { identity: { status: 'verified', infoHash: hashOf('sha256', INFO.v2) } },
    });
  });

  it.each([
    ['the release', { infoHash: OTHER }, {}],
    ['the provider with the artifact', {}, { infoHash: OTHER }],
    ['a hash of another version', { infoHash: 'f'.repeat(64) }, {}],
  ])('refuses an artifact that contradicts %s', async (_name, release, artifact) => {
    for (const { resolve, publish, identities, logger } of [
      torrent(INFO.v1, artifact),
      magnet(artifact),
    ]) {
      identities.record(SAMPLE, REF, { v1: V1, v2: null });
      expect(codeOf(await resolve(publish('r1', release)))).toBe('IDENTITY_MISMATCH');
      expect(identities.find(SAMPLE, REF)).toBeUndefined();
      expect(JSON.stringify(logger.entries)).not.toMatch(/f{40}|a{40}/);
    }
  });

  it('forgets a verification once the reference leads elsewhere', async () => {
    const { resolve, publish, identities } = magnet();
    identities.record(SAMPLE, REF, { v1: HASH, v2: null });
    await resolve(publish('r1'));
    expect(identities.find(SAMPLE, REF)).toBeDefined();
    identities.record(SAMPLE, REF, { v1: V1, v2: null });
    await resolve(publish('r1'));
    expect(identities.find(SAMPLE, REF)).toBeUndefined();
  });
});

describe('artifacts', () => {
  it.each<[string, () => unknown, string]>([
    ['malformed metadata', () => fakeTorrent(Buffer.from('<html>')), 'INVALID_ARTIFACT'],
    [
      'an unknown version',
      () => fakeTorrent(torrentOf({ ...INFO.v2, 'meta version': 9 })),
      'UNSUPPORTED_ARTIFACT',
    ],
    [
      'an ambiguous link',
      () => fakeMagnet({ uri: `magnet:?xt=urn:btih:${HASH}&xt=urn:btih:${OTHER}` }),
      'INVALID_ARTIFACT',
    ],
    ['another category', () => fakeMagnet({ category: 'game' }), 'INVALID_ARTIFACT'],
    ['an expired artifact', () => fakeMagnet({ expiresAt: Date.now() }), 'EXPIRED_ARTIFACT'],
    ['what is no artifact', () => ({ url: 'https://a.example/x.torrent' }), 'INVALID_OUTPUT'],
    ['more than 5 MiB', () => fakeTorrent(new Uint8Array(5 * 1024 * 1024 + 1)), 'INVALID_OUTPUT'],
  ])('refuses %s', async (_name, produce, code) => {
    const { resolve, publish, counts, logger } = createResolutionHarness([resolving(produce)]);
    const outcome = await resolve(publish('r1'));
    expect(outcome).toMatchObject({ ok: false, provider: SAMPLE, error: { code } });
    expect(counts()[`resolution/${code}`]).toBe(1);
    expect(JSON.stringify([outcome, logger.entries])).not.toMatch(/a{40}|a\.example/);
  });

  it('gives everybody who waited their own bytes', async () => {
    const { resolve, publish, executor } = torrent();
    const [one, other] = await Promise.all([resolve(publish('r1')), resolve(publish('r1'))]);
    expect(executor.calls).toHaveLength(1);
    if (!one.ok || !other.ok) throw new Error('not resolved');
    const [first, second] = [one.value.artifact, other.value.artifact];
    if (first.type !== 'torrent' || second.type !== 'torrent') throw new Error('no torrent');
    expect(first.bytes).toEqual(new Uint8Array(torrentOf(INFO.v1)));
    first.bytes.fill(0);
    expect(second.bytes).toEqual(new Uint8Array(torrentOf(INFO.v1)));
  });
});

describe('references', () => {
  it('refuses what is no reference without asking anybody', async () => {
    const { resolve, publish, executor, counts } = magnet();
    const id = publish('r1');
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(await resolve(id)).toMatchObject({ ok: false, error: { code: 'EXPIRED_REFERENCE' } });
    const outcome = await resolve('https://a.example/x.torrent');
    expect(outcome).toEqual({
      ok: false,
      error: { code: 'INVALID_REFERENCE', message: 'The reference is not valid' },
    });
    expect(executor.calls).toEqual([]);
    expect(counts()).toEqual({
      'resolution/EXPIRED_REFERENCE': 1,
      'resolution/INVALID_REFERENCE': 1,
    });
  });

  it('asks nobody but the provider and version that issued it', async () => {
    const never = vi.fn(() => fakeMagnet());
    const { resolve, publish, executor } = createResolutionHarness([
      resolving(() => {
        throw new ProviderError('UNAVAILABLE', 'down');
      }),
      resolving(never, { manifest: { id: 'other' } }),
      resolving(never, { manifest: { id: 'off' }, enabled: false }),
    ]);
    const from = (id: string, version = '1.0.0') => resolve(publish('r1', {}, { id, version }));
    expect(codeOf(await from('sample'))).toBe('UNAVAILABLE');
    expect(codeOf(await from('gone'))).toBe('UNKNOWN_PROVIDER');
    expect(codeOf(await from('off'))).toBe('PROVIDER_DISABLED');
    expect(codeOf(await from('other', '0.9.0'))).toBe('VERSION_MISMATCH');
    expect(never).not.toHaveBeenCalled();
    expect(executor.calls.map(({ id }) => id)).toEqual(['sample']);
    expect(codeOf(await from('other'))).toBe('ok');
  });

  it('passes on what the provider says, with its hint', async () => {
    const { resolve, publish } = createResolutionHarness([
      resolving(() => {
        throw new ProviderError('RATE_LIMITED', 'secret text', { retry: { retryAfterMs: 5000 } });
      }),
    ]);
    const outcome = await resolve(publish('r1'));
    expect(outcome).toMatchObject({
      error: { code: 'RATE_LIMITED', retry: { retryAfterMs: 5000 } },
    });
    expect(JSON.stringify(outcome)).not.toContain('secret');
  });
});

describe('metadata', () => {
  it('keeps what the search knew, with its provenance', async () => {
    const { resolve, publish, guidOf } = magnet({
      attributes: { quality: '1080P' },
      provenance: { name: 'source' },
    });
    const outcome = await resolve(
      publish('r1', {
        infoHash: HASH,
        metadata: {
          name: 'Listed',
          description: 'Known',
          bio: null,
          releaseDate: '2021-03-14',
          attributes: { quality: '1080p', 'sample.custom': [1, { deep: null }] },
        },
        provenance: { name: 'inferred', description: 'source', infoHash: 'source' },
      }),
    );
    expect(outcome).toMatchObject({
      value: {
        guid: guidOf(SAMPLE, REF),
        searchMetadata: 'merged',
        artifact: {
          infoHash: HASH,
          metadata: {
            name: 'Reel',
            description: 'Known',
            bio: null,
            releaseDate: '2021-03-14',
            attributes: { quality: '1080p', 'sample.custom': [1, { deep: null }] },
          },
          provenance: { name: 'source', description: 'source', infoHash: 'source' },
        },
        conflicts: [
          { field: 'name', used: 'resolution', other: { value: 'Listed', provenance: 'inferred' } },
        ],
      },
    });
  });

  it('does not bring back metadata that the source has refused since', async () => {
    let refusing = true;
    const { resolve, publish } = createResolutionHarness([
      resolving(() => {
        if (refusing) throw new ProviderError('ACCESS_DENIED', 'no');
        return fakeMagnet();
      }),
    ]);
    const described = {
      metadata: { name: 'Reel', description: 'Known', bio: null, releaseDate: null },
    };
    const id = publish('r1', described);
    expect(codeOf(await resolve(id))).toBe('ACCESS_DENIED');
    refusing = false;
    expect(await resolve(id)).toMatchObject({
      value: { artifact: { metadata: { description: null } } },
    });
    vi.advanceTimersByTime(1);
    expect(await resolve(publish('r1', described))).toMatchObject({
      value: { artifact: { metadata: { description: 'Known' } } },
    });
  });

  it('does not take over what the source said before it refused, however late it arrives', async () => {
    const { resolve, publish, calls, known, references } = createResolutionHarness([
      resolving(() => fakeMagnet(), {
        health: () => {
          throw new ProviderError('CHALLENGE_REQUIRED', 'no');
        },
      }),
    ]);
    const candidate = releaseCandidateSchema.parse(
      fakeRelease('r1', {
        metadata: { name: 'Reel', description: 'Known', bio: null, releaseDate: null },
      }),
    );
    const before = calls.refusals(SAMPLE);
    await calls.health(SAMPLE, new AbortController().signal);
    known.remember(SAMPLE, candidate, before);
    expect(await resolve(references.issue(SAMPLE, candidate))).toMatchObject({
      value: { searchMetadata: 'unavailable', artifact: { metadata: { description: null } } },
    });
    expect(await resolve(publish('r1'))).toMatchObject({ value: { searchMetadata: 'merged' } });
  });

  it('says so when what the search knew is gone, and invents nothing', async () => {
    const release = {
      infoHash: HASH,
      metadata: { name: 'Reel', description: 'Known', bio: null, releaseDate: '2021-03-14' },
      provenance: { infoHash: 'source', name: 'source' },
    } as const;
    const id = magnet().publish('r1', release);
    // Another run with the same key.
    const { resolve } = magnet({ infoHash: null });
    expect(await resolve(id)).toMatchObject({
      value: {
        searchMetadata: 'unavailable',
        artifact: {
          // Only the hash is in the reference, because the artifact is checked against it.
          infoHash: HASH,
          metadata: { name: 'Reel', description: null, bio: null, releaseDate: null },
          provenance: { infoHash: 'source' },
        },
        conflicts: [],
      },
    });
  });

  it('does not remember what seems to hold a credential', async () => {
    const { resolve, publish } = magnet();
    const id = publish('r1', { attributes: { artworkUrl: 'https://a.example/x?token=abc' } });
    expect(await resolve(id)).toMatchObject({
      value: { artifact: { metadata: { attributes: {} } } },
    });
  });
});

describe('sharing, cancellation and limits', () => {
  it('shares a call only among requests for the same release, and never its result', async () => {
    const { resolve, publish, executor, counts } = createResolutionHarness([
      resolving(() => after(100, () => fakeMagnet())),
    ]);
    const all = Promise.all(
      [publish('r1'), publish('r1'), publish('r2'), publish('r1', { infoHash: OTHER })].map((id) =>
        resolve(id),
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    // The last one is bound to a declaration that the shared answer contradicts.
    expect((await all).map(codeOf)).toEqual(['ok', 'ok', 'ok', 'IDENTITY_MISMATCH']);
    expect(executor.calls).toHaveLength(2);
    expect(counts()['resolution-coalesced']).toBe(2);

    const again = resolve(publish('r1'));
    await vi.advanceTimersByTimeAsync(100);
    await again;
    expect(executor.calls).toHaveLength(3);
  });

  it('ends one waiting request without ending the others', async () => {
    const { resolve, publish } = createResolutionHarness([
      resolving(() => after(100, () => fakeMagnet())),
    ]);
    const leaving = new AbortController();
    const first = resolve(publish('r1'), leaving.signal);
    const second = resolve(publish('r1'));
    await vi.advanceTimersByTimeAsync(50);
    leaving.abort();
    expect(codeOf(await first)).toBe('CANCELLED');
    await vi.advanceTimersByTimeAsync(50);
    expect(codeOf(await second)).toBe('ok');
  });

  it('tells the provider once nobody waits any more', async () => {
    const { resolve, publish, calls } = createResolutionHarness([
      resolving((_ref, call) => untilEnded(call)),
    ]);
    const caller = new AbortController();
    const pending = resolve(publish('r1'), caller.signal);
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    expect(codeOf(await pending)).toBe('CANCELLED');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.providers()).toMatchObject([{ active: 0, abandoned: 0 }]);
  });

  it('does not start for a caller that has gone', async () => {
    const { resolve, publish, executor } = magnet();
    expect(codeOf(await resolve(publish('r1'), AbortSignal.abort()))).toBe('CANCELLED');
    expect(executor.calls).toEqual([]);
  });

  it('ignores a result that arrives after the deadline', async () => {
    const { resolve, publish, identities } = createResolutionHarness(
      [resolving(() => after(1500, () => fakeTorrent(torrentOf(INFO.v1))))],
      { providerTimeoutMs: 1000 },
    );
    const pending = resolve(publish('r1'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(codeOf(await pending)).toBe('TIMEOUT');
    await vi.advanceTimersByTimeAsync(1000);
    expect(identities.find(SAMPLE, REF)).toBeUndefined();
  });

  it('honors a shorter deadline of the caller', async () => {
    const { resolve, publish } = createResolutionHarness([resolving(hang)]);
    const caller = new AbortController();
    const pending = resolve(publish('r1'), caller.signal);
    caller.abort(new DOMException('late', 'TimeoutError'));
    expect(codeOf(await pending)).toBe('TIMEOUT');
  });

  it('lets nobody join a call of a provider that is leaving service, but finishes it', async () => {
    let finish = (): void => undefined;
    const { publish, resolve, executor } = createResolutionHarness([
      {
        resolve: () =>
          new Promise((done) => {
            finish = () => {
              done(fakeMagnet());
            };
          }),
      },
    ]);
    const id = publish('sample:1');
    const running = resolve(id);
    await vi.waitFor(() => {
      expect(executor.calls).toHaveLength(1);
    });
    const drained = executor.drain('sample', 1000);
    await expect(resolve(id)).resolves.toMatchObject({
      ok: false,
      error: { code: 'PROVIDER_STOPPED' },
    });
    finish();
    await expect(running).resolves.toMatchObject({ ok: true, value: { searchMetadata: 'merged' } });
    await drained;
    expect(executor.calls).toHaveLength(1);
  });

  it('shares slots and the budget of unreturned calls with searches and probes', async () => {
    const stuck: FakeProvider = { search: hang, resolve: hang, health: hang };
    const { resolve, publish, calls, executor } = createResolutionHarness([stuck], {
      concurrency: 2,
      providerConcurrency: 2,
      providerTimeoutMs: 1000,
    });
    const query = searchQuerySchema.parse({ category: 'movie', title: 'x' });
    const { signal } = new AbortController();
    const running = [
      calls.search(SAMPLE, query, signal),
      calls.health(SAMPLE, signal),
      resolve(publish('r1')),
    ];
    await vi.advanceTimersByTimeAsync(500);
    // Both slots are taken, so the resolution waits.
    expect(executor.calls.map(({ request }) => request.operation)).toEqual(['search', 'health']);
    await vi.advanceTimersByTimeAsync(500);
    expect((await Promise.all(running)).map(codeOf)).toEqual(['TIMEOUT', 'TIMEOUT', 'TIMEOUT']);

    const more = [resolve(publish('r2')), resolve(publish('r3'))];
    await vi.advanceTimersByTimeAsync(1000);
    expect((await Promise.all(more)).map(codeOf)).toEqual(['TIMEOUT', 'TIMEOUT']);
    // Four calls never returned. No operation gets another one.
    expect(codeOf(await resolve(publish('r4')))).toBe('UNAVAILABLE');
    expect(codeOf(await calls.search(SAMPLE, query, signal))).toBe('UNAVAILABLE');
    expect(executor.calls).toHaveLength(4);
  });

  it('refuses everything once the service is stopping', async () => {
    const { resolve, publish, calls } = magnet();
    calls.close();
    expect(codeOf(await resolve(publish('r1')))).toBe('UNAVAILABLE');
  });
});
