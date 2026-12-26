import { createFakeClock } from '@trickstarr/provider-testing';
import { releaseRef } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { createReferenceCodec } from '../../src/application/resolution/reference.js';
import { createCursorCodec } from '../../src/application/search/cursor.js';
import { sealerWith } from '../support/search.js';

const A = { id: 'a', version: '1.0.0' };
const HASH = 'a'.repeat(40);
const RELEASE = {
  ref: releaseRef('item:7?key=hunter2'),
  category: 'movie',
  infoHash: HASH,
  provenance: { infoHash: 'source', name: 'source' },
} as const;
/** What comes back: of the provenance only that of the hash. */
const OPENED = {
  ref: RELEASE.ref,
  category: 'movie',
  infoHash: HASH,
  infoHashOrigin: 'source',
};

const setup = (key = 1) => {
  const clock = createFakeClock();
  const sealer = sealerWith(key);
  return { clock, sealer, codec: createReferenceCodec({ sealer, clock, ttlSeconds: 60 }) };
};

describe('release references', () => {
  it('returns exactly what was issued', () => {
    const { codec } = setup();
    expect(codec.open(codec.issue(A, RELEASE))).toEqual({ provider: A, ...OPENED });
    const { ref, category } = RELEASE;
    const unknown = { ref, category, infoHash: null };
    expect(codec.open(codec.issue(A, { ...unknown, provenance: {} }))).toEqual({
      provider: A,
      ...unknown,
    });
  });

  it('reveals nothing', () => {
    const { codec } = setup();
    const id = codec.issue(A, RELEASE);
    expect(id).toMatch(/^[\w-]+$/);
    expect(Buffer.from(id, 'base64url').toString('latin1')).not.toMatch(/item|hunter2|1\.0\.0/);
    expect(codec.issue(A, RELEASE)).not.toBe(id);
  });

  it('stays within the limit of the SDK for the longest names', () => {
    const { codec } = setup();
    const ref = releaseRef('"'.repeat(2048));
    const provider = { id: 'p'.repeat(40), version: `1.0.0-${'x'.repeat(250)}` };
    const release = { ref, category: 'series', infoHash: 'b'.repeat(64) } as const;
    const id = codec.issue(provider, { ...release, provenance: { infoHash: 'inferred' } });
    expect(id.length).toBeLessThanOrEqual(4096);
    expect(codec.open(id)).toEqual({ provider, ...release, infoHashOrigin: 'inferred' });
  });

  it('expires', () => {
    const { codec, clock } = setup();
    const id = codec.issue(A, RELEASE);
    clock.advance(59_999);
    expect(codec.open(id)).toMatchObject({ provider: A });
    clock.advance(1);
    expect(codec.open(id)).toBe('EXPIRED_REFERENCE');
  });

  it('refuses what has been altered, cut or was sealed with another key', () => {
    const { codec } = setup();
    const id = codec.issue(A, RELEASE);
    for (let at = 0; at < id.length; at += 1) {
      const other = id[at] === 'A' ? 'Q' : 'A';
      expect(codec.open(id.slice(0, at) + other + id.slice(at + 1))).toBe('INVALID_REFERENCE');
    }
    for (const broken of ['', 'x', id.slice(1), id.slice(0, -4), `${id}=`, `${id} `, id + id]) {
      expect(codec.open(broken)).toBe('INVALID_REFERENCE');
    }
    expect(setup(5).codec.open(id)).toBe('INVALID_REFERENCE');
  });

  it('refuses URLs, plain references and oversized input', () => {
    const { codec } = setup();
    for (const text of [
      'https://a.example/x',
      'magnet:?xt=urn:btih:x',
      RELEASE.ref,
      'A'.repeat(4097),
    ]) {
      expect(codec.open(text)).toBe('INVALID_REFERENCE');
    }
  });

  it('refuses other kinds of tokens even if they were sealed with the same key', () => {
    const { codec, sealer, clock } = setup();
    const cursors = createCursorCodec({ sealer, clock, ttlSeconds: 60 });
    const cursor = cursors.encode('binding', { sources: [], returned: 0, seen: [] });
    expect(codec.open(cursor)).toBe('INVALID_REFERENCE');
    const header = { purpose: 'release-reference', format: 1, expiresAt: 1e15, ...A };
    const sealed = (changes: object, ref = 'x') =>
      codec.open(sealer.seal(`${JSON.stringify({ ...header, ...changes })}\n${ref}`));
    expect(sealed({})).toMatchObject({ provider: A, ref: 'x' });
    expect(sealed({ purpose: 'search-cursor' })).toBe('INVALID_REFERENCE');
    expect(sealed({ format: 2 })).toBe('INVALID_REFERENCE');
    expect(sealed({}, '')).toBe('INVALID_REFERENCE');
  });
});
