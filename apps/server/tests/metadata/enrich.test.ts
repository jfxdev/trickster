import type { JsonObject } from '@trickstarr/sdk';
import { enrich, type MetadataProvider } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFakeMetadataProvider,
  type FakeWork,
} from '../../../../tests/support/fake-metadata-provider.js';
import { hang } from '../../../../tests/support/fake-executor.js';
import { released } from '../support/ranking.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const clock = { now: () => Date.now() };
const ask = (
  provider: MetadataProvider | undefined,
  release = released('Paper'),
  { signal = new AbortController().signal, timeoutMs = 1000 } = {},
) => enrich(provider, release, { signal, deadline: Date.now() + timeoutMs, clock });
const knowing = (work: FakeWork | ((signal: AbortSignal) => unknown)) =>
  createFakeMetadataProvider({ Paper: work });
const identity = { id: 'fake-metadata', version: '1.0.0' };

describe('enrichment', () => {
  it('is optional', async () => {
    const release = released('Paper', { year: 2021 });
    await expect(ask(undefined, release)).resolves.toEqual({
      metadata: release.metadata,
      provider: null,
      filled: [],
      conflicts: [],
    });
  });

  it('fills gaps and says where the values are from', async () => {
    const release = released('Paper', { year: null, 'a.custom': [1] });
    const before = structuredClone(release);
    const provider = knowing({
      metadata: { bio: 'About paper.', attributes: { year: 2021, genres: ['Drama'] } },
      provenance: { bio: 'source', 'attributes.year': 'inferred' },
    });
    const enriched = await ask(provider, release);
    expect(enriched).toEqual({
      metadata: {
        ...release.metadata,
        bio: 'About paper.',
        attributes: { 'a.custom': [1], year: 2021, genres: ['Drama'] },
      },
      provider: identity,
      filled: [
        { field: 'attributes.genres', value: ['Drama'], provenance: 'unknown' },
        { field: 'attributes.year', value: 2021, provenance: 'inferred' },
        { field: 'bio', value: 'About paper.', provenance: 'source' },
      ],
      conflicts: [],
    });
    expect(release).toEqual(before);
  });

  it('never replaces what the release says, and reports the difference', async () => {
    const release = released(
      'Paper',
      { year: 2020, genres: ['Drama'], ids: { b: 1, a: 2 } },
      { description: 'Ours.' },
    );
    const provider = knowing({
      metadata: {
        name: 'The Paper',
        description: 'Theirs.',
        attributes: { year: 2021, genres: ['Drama'], ids: { a: 2, b: 1 } },
      },
      provenance: { name: 'source', 'attributes.year': 'source' },
    });
    const { metadata, filled, conflicts } = await ask(provider, release);
    expect(metadata).toEqual(release.metadata);
    expect(filled).toEqual([]);
    expect(conflicts).toEqual([
      { field: 'attributes.year', value: 2021, provenance: 'source' },
      { field: 'name', value: 'The Paper', provenance: 'source' },
      { field: 'description', value: 'Theirs.', provenance: 'unknown' },
    ]);
  });

  it('does not depend on the order in which values arrive', async () => {
    const entries = [
      ['year', 2021],
      ['toString', 'x'],
      ['edition', 'first'],
    ] as const;
    const of = (list: typeof entries | readonly (typeof entries)[number][]) =>
      ask(knowing({ metadata: { attributes: Object.fromEntries(list) as JsonObject } }));
    const one = await of(entries);
    expect(one.filled).toHaveLength(3);
    expect(JSON.stringify(await of(entries.toReversed()))).toBe(JSON.stringify(one));
  });

  it('changes nothing if the work is not known', async () => {
    const provider = createFakeMetadataProvider({});
    const release = released('Paper');
    const result = await ask(provider, release);
    expect(result).toEqual({
      metadata: release.metadata,
      provider: identity,
      filled: [],
      conflicts: [],
    });
  });

  it('tells the metadata provider about the work only', async () => {
    const provider = knowing({});
    const attributes = { year: 2021, languages: 'odd', 'a.private': 'x' };
    await ask(provider, released('Paper', attributes, { infoHash: 'a'.repeat(40), seeders: 1 }));
    expect(provider.subjects).toEqual([
      { category: 'movie', name: 'Paper', releaseDate: null, attributes: { year: 2021 } },
    ]);
  });
});

describe('failures leave the release as it is', () => {
  const large = Object.fromEntries(
    Array.from({ length: 6 }, (_, index) => [`t${String(index)}`, 'x'.repeat(1900)]),
  );
  const answering = (metadata: object, provenance: object = {}) => ({
    ok: true,
    value: {
      metadata: { name: 'Paper', description: null, bio: null, releaseDate: null, ...metadata },
      provenance,
    },
  });

  it.each<[string, (signal: AbortSignal) => unknown, string]>([
    ['a typed failure', () => ({ ok: false, error: 'RATE_LIMITED' }), 'RATE_LIMITED'],
    ['an unknown failure', () => ({ ok: false, error: 'private detail' }), 'INTERNAL'],
    [
      'an exception',
      () => {
        throw new Error('private detail');
      },
      'INTERNAL',
    ],
    ['no answer at all', () => undefined, 'INTERNAL'],
    ['a malformed date', () => answering({ releaseDate: '2021' }), 'INVALID_OUTPUT'],
    ['markup', () => answering({ bio: '<script>x</script>' }), 'INVALID_OUTPUT'],
    ['an invented origin', () => answering({}, { bio: 'source' }), 'INVALID_OUTPUT'],
    ['a credential', () => answering({ attributes: { apiKey: 'x' } }), 'INVALID_OUTPUT'],
    ['too much in total', () => answering({ attributes: large }), 'INVALID_OUTPUT'],
  ])('for %s', async (_name, work, error) => {
    const own = Object.fromEntries(
      Object.entries(large).map(([key, text]) => [`own-${key}`, text]),
    );
    const release = released('Paper', own);
    const result = await ask(knowing(work), release);
    expect(result).toEqual({
      metadata: release.metadata,
      provider: identity,
      filled: [],
      conflicts: [],
      error,
    });
  });

  it('when a provider throws at once', async () => {
    const provider = {
      ...knowing({}),
      lookup: () => {
        throw new Error('x');
      },
    };
    await expect(ask(provider)).resolves.toMatchObject({ error: 'INTERNAL' });
  });

  it('at the deadline, even if the provider ignores it', async () => {
    let seen: AbortSignal | undefined;
    const work = ask(
      knowing((signal) => {
        seen = signal;
        return hang();
      }),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(work).resolves.toMatchObject({ error: 'TIMEOUT' });
    expect(seen?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['ignores it', () => hang()],
    [
      'reports it',
      (signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('stopped'));
          });
        }),
    ],
  ])('on cancellation, whether the provider %s', async (_name, work) => {
    const controller = new AbortController();
    const running = ask(knowing(work), released('Paper'), { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await expect(running).resolves.toMatchObject({ error: 'CANCELLED' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('without asking when it is too late already', async () => {
    const provider = knowing({});
    const signal = AbortSignal.abort();
    await expect(ask(provider, undefined, { signal })).resolves.toMatchObject({
      error: 'CANCELLED',
    });
    await expect(ask(provider, undefined, { timeoutMs: 0 })).resolves.toMatchObject({
      error: 'TIMEOUT',
    });
    expect(provider.subjects).toEqual([]);
  });

  it('waits for a deadline far away', async () => {
    const work = ask(
      knowing(() => new Promise((resolve) => setTimeout(resolve, 5000, { ok: true, value: null }))),
      undefined,
      { timeoutMs: 2 ** 40 },
    );
    await vi.advanceTimersByTimeAsync(5000);
    await expect(work).resolves.not.toHaveProperty('error');
  });
});
