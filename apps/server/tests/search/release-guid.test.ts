import { releaseRef } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { createReleaseGuid } from '../../src/application/identity/release-guid.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { createHarness, page, sealerWith } from '../support/search.js';

const REF = releaseRef('item:7?key=hunter2');
const HASH = 'c'.repeat(40);

describe('the GUID of a release', () => {
  it('is always the same for one release of one provider, and only for that', () => {
    const guidOf = createReleaseGuid(sealerWith(1));
    const guid = guidOf({ id: 'a' }, REF);
    // A restart changes nothing.
    expect(createReleaseGuid(sealerWith(1))({ id: 'a' }, REF)).toBe(guid);
    const others = [
      guidOf({ id: 'b' }, REF),
      guidOf({ id: 'a' }, releaseRef('item:8')),
      // Another API key.
      createReleaseGuid(sealerWith(2))({ id: 'a' }, REF),
      // The parts cannot run into each other.
      guidOf({ id: 'a","item' }, releaseRef('7')),
      guidOf({ id: 'a' }, releaseRef('item","7')),
    ];
    expect(new Set([guid, ...others]).size).toBe(6);
  });

  it('is a contract. Changing how it is computed makes every release look new', () => {
    // HMAC-SHA-256 with a key of 32 bytes 0x02 over `["release-guid",1,"a","item:7?key=hunter2"]`.
    expect(createReleaseGuid(sealerWith(1))({ id: 'a' }, REF)).toBe(
      '_4w4bwprQge4kH13smi5XZvBqNkeKVoebW6urBoPWto',
    );
  });

  it('reveals nothing', () => {
    const guid = createReleaseGuid(sealerWith(1))({ id: 'provider' }, REF);
    expect(guid).toMatch(/^[\w-]{43}$/);
    expect(Buffer.from(guid, 'base64url').toString('latin1')).not.toMatch(/item|hunter2|provider/);
  });
});

describe('GUIDs in a search', () => {
  it('stay the same while versions, declarations and what is verified change', async () => {
    const guidsOf = async (version: string, infoHash: string | null, verified: boolean) => {
      const { search, identities } = createHarness({
        providers: [
          {
            manifest: { id: 'a', version },
            search: () => ({ items: [fakeRelease('a1', { infoHash })] }),
          },
        ],
      });
      if (verified)
        identities.record({ id: 'a', version }, releaseRef('a1'), { v1: HASH, v2: null });
      return (await search()).items.map(({ guid }) => guid);
    };
    const [guid] = await guidsOf('1.0.0', null, false);
    expect(guid).toBeDefined();
    expect(await guidsOf('2.0.0', null, false)).toEqual([guid]);
    expect(await guidsOf('1.0.0', HASH, false)).toEqual([guid]);
    expect(await guidsOf('1.0.0', HASH, true)).toEqual([guid]);
  });

  it('are kept by every alternative of a merged item', async () => {
    const { search, identities } = createHarness({
      providers: ['a', 'b'].map((id) => ({ manifest: { id }, search: () => page(['1']) })),
    });
    const apart = (await search()).items.map(({ guid }) => guid);
    expect(new Set(apart).size).toBe(2);
    for (const id of ['a', 'b']) {
      identities.record({ id, version: '1.0.0' }, releaseRef('1'), { v1: HASH, v2: null });
    }
    const { items } = await search();
    expect(items).toHaveLength(1);
    expect(items.flatMap((item) => [item, ...item.alternatives]).map(({ guid }) => guid)).toEqual(
      apart,
    );
  });
});
