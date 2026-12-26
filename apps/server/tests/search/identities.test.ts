import { createFakeClock } from '@trickstarr/provider-testing';
import { releaseRef } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import type { InfoHashes } from '../../src/application/artifacts/info-hashes.js';
import { createIdentityLedger } from '../../src/application/identity/verified-identities.js';

const A = { id: 'a', version: '1.0.0' };
const HASH = 'c'.repeat(40);
const V2 = 'e'.repeat(64);
const ref = (index: number) => releaseRef(`r${String(index)}`);

const setup = (maxEntries?: number) => {
  const clock = createFakeClock();
  const ledger = createIdentityLedger({
    clock,
    keyOf: ({ id, version }, name) => JSON.stringify([id, version, name]),
    ...(maxEntries === undefined ? {} : { maxEntries }),
  });
  return { clock, ledger };
};

describe('identity ledger', () => {
  it('returns what was recorded for exactly this provider, version and reference', () => {
    const { ledger, clock } = setup();
    const identity = {
      infoHash: HASH,
      infoHashes: { v1: HASH, v2: null },
      basis: 'torrent',
      verifiedAt: clock.now(),
    };
    expect(ledger.record(A, ref(1), { v1: HASH, v2: null })).toEqual(identity);
    clock.advance(5);
    expect(ledger.find(A, ref(1))).toEqual(identity);
    expect(ledger.find(A, ref(2))).toBeUndefined();
    expect(ledger.find({ ...A, id: 'b' }, ref(1))).toBeUndefined();
    expect(ledger.find({ ...A, version: '1.0.1' }, ref(1))).toBeUndefined();
  });

  it('keeps both hashes of a hybrid, and goes by the one of version 1', () => {
    const { ledger } = setup();
    ledger.record(A, ref(1), { v1: HASH, v2: V2 });
    expect(ledger.find(A, ref(1))).toMatchObject({
      infoHash: HASH,
      infoHashes: { v1: HASH, v2: V2 },
    });
    ledger.record(A, ref(2), { v1: null, v2: V2 });
    expect(ledger.find(A, ref(2))).toMatchObject({ infoHash: V2 });
  });

  it('refuses what is not an info hash', () => {
    const { ledger } = setup();
    for (const hashes of [
      ...['', 'nope', 'g'.repeat(40), HASH + 'c', HASH.toUpperCase(), V2].map((v1) => ({
        v1,
        v2: null,
      })),
      { v1: HASH, v2: HASH },
      { v1: null, v2: null } as unknown as InfoHashes,
    ]) {
      expect(() => ledger.record(A, ref(1), hashes)).toThrow(TypeError);
    }
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('takes the latest finding, and forgets on request', () => {
    const { ledger } = setup();
    ledger.record(A, ref(1), { v1: HASH, v2: V2 });
    ledger.record(A, ref(1), { v1: 'd'.repeat(40), v2: null });
    expect(ledger.find(A, ref(1))?.infoHashes).toEqual({ v1: 'd'.repeat(40), v2: null });
    ledger.forget(A, ref(1));
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('remembers for a day', () => {
    const { ledger, clock } = setup();
    ledger.record(A, ref(1), { v1: HASH, v2: null });
    clock.advance(24 * 60 * 60 * 1000 - 1);
    expect(ledger.find(A, ref(1))).toBeDefined();
    clock.advance(1);
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('is bounded, and drops what has not been used for longest', () => {
    const { ledger } = setup(3);
    for (const index of [1, 2, 3]) ledger.record(A, ref(index), { v1: HASH, v2: null });
    ledger.find(A, ref(1));
    ledger.record(A, ref(4), { v1: HASH, v2: null });
    const known = [1, 2, 3, 4].filter((index) => ledger.find(A, ref(index)) !== undefined);
    expect(known).toEqual([1, 3, 4]);
  });
});
