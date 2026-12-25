import { createFakeClock } from '@trickster/provider-testing';
import { releaseRef } from '@trickster/sdk';
import { describe, expect, it } from 'vitest';
import { createIdentityLedger } from '../../src/application/identity/verified-identities.js';

const A = { id: 'a', version: '1.0.0' };
const HASH = 'c'.repeat(40);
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
    const { ledger } = setup();
    ledger.record(A, ref(1), { infoHash: HASH.toUpperCase(), basis: 'torrent' });
    expect(ledger.find(A, ref(1))).toEqual({ infoHash: HASH, basis: 'torrent' });
    expect(ledger.find(A, ref(2))).toBeUndefined();
    expect(ledger.find({ ...A, id: 'b' }, ref(1))).toBeUndefined();
    expect(ledger.find({ ...A, version: '1.0.1' }, ref(1))).toBeUndefined();
  });

  it('refuses what is not an info hash', () => {
    const { ledger } = setup();
    for (const infoHash of ['', 'nope', 'g'.repeat(40), HASH + 'c']) {
      expect(() => {
        ledger.record(A, ref(1), { infoHash, basis: 'torrent' });
      }).toThrow();
    }
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('takes the latest finding, and forgets on request', () => {
    const { ledger } = setup();
    ledger.record(A, ref(1), { infoHash: HASH, basis: 'torrent' });
    ledger.record(A, ref(1), { infoHash: 'd'.repeat(40), basis: 'torrent' });
    expect(ledger.find(A, ref(1))).toEqual({ infoHash: 'd'.repeat(40), basis: 'torrent' });
    ledger.forget(A, ref(1));
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('remembers for a day', () => {
    const { ledger, clock } = setup();
    ledger.record(A, ref(1), { infoHash: HASH, basis: 'torrent' });
    clock.advance(24 * 60 * 60 * 1000 - 1);
    expect(ledger.find(A, ref(1))).toBeDefined();
    clock.advance(1);
    expect(ledger.find(A, ref(1))).toBeUndefined();
  });

  it('is bounded, and drops what has not been used for longest', () => {
    const { ledger } = setup(3);
    for (const index of [1, 2, 3])
      ledger.record(A, ref(index), { infoHash: HASH, basis: 'torrent' });
    ledger.find(A, ref(1));
    ledger.record(A, ref(4), { infoHash: HASH, basis: 'torrent' });
    const known = [1, 2, 3, 4].filter((index) => ledger.find(A, ref(index)) !== undefined);
    expect(known).toEqual([1, 3, 4]);
  });
});
