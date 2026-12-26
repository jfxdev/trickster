import { artifactSchema } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { MAX_MAGNET_LENGTH, readMagnet } from '../../src/application/artifacts/magnet.js';

const V1 = '0123456789abcdef0123456789abcdef01234567';
// The same 20 bytes.
const BASE32 = 'AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH';
const V2 = 'c'.repeat(64);
const BTIH = `xt=urn:btih:${V1}`;
const BTMH = `xt=urn:btmh:1220${V2}`;
const read = (query: string) => readMagnet(`magnet:?${query}`);

describe('magnet links', () => {
  it.each([
    ['hexadecimal', BTIH, V1, null],
    ['upper case', `xt=urn:btih:${V1.toUpperCase()}`, V1, null],
    ['base32', `xt=urn:btih:${BASE32}`, V1, null],
    ['lower-case base32', `xt=urn:btih:${BASE32.toLowerCase()}`, V1, null],
    ['version 2', BTMH, null, V2],
    ['a hybrid', `${BTMH}&${BTIH}`, V1, V2],
    ['numbered topics', `xt.1=urn:btih:${V1}&xt.2=urn:btmh:1220${V2}`, V1, V2],
    ['the same topic twice', `${BTIH}&xt=urn:btih:${BASE32}`, V1, null],
    ['an encoded topic', `xt=urn%3Abtih%3A${V1}`, V1, null],
    ['a topic of another network', `xt=urn:sha1:ABC&${BTIH}`, V1, null],
  ])('reads %s', (_name, query, v1, v2) => {
    const { uri, infoHashes } = read(query);
    expect(infoHashes).toEqual({ v1, v2 });
    const topics = [
      ...(v1 === null ? [] : [`xt=urn:btih:${v1}`]),
      ...(v2 === null ? [] : [`xt=urn:btmh:1220${v2}`]),
    ];
    expect(uri).toBe(`magnet:?${topics.join('&')}`);
    expect(readMagnet(uri)).toEqual({ uri, infoHashes });
  });

  it.each([
    ['another scheme', `https://a.example/?${BTIH}`],
    ['no parameters', 'magnet:?'],
    ['no topic', 'magnet:?dn=name'],
    ['only a topic of another network', 'magnet:?xt=urn:ed2k:31D6CFE0D16AE931B73C59D7E0C089C0'],
    ['a hash that is too short', `magnet:?xt=urn:btih:${V1.slice(1)}`],
    ['a hash that is no hash', `magnet:?xt=urn:btih:${'z'.repeat(40)}`],
    ['foreign base32 characters', `magnet:?xt=urn:btih:${'1'.repeat(32)}`],
    ['a malformed topic next to a good one', `magnet:?${BTIH}&xt=urn:btih:nope`],
    ['another kind of multihash', `magnet:?xt=urn:btmh:1114${V1}`],
    ['two torrents', `magnet:?${BTIH}&xt=urn:btih:${'f'.repeat(40)}`],
    ['two torrents of version 2', `magnet:?${BTMH}&xt=urn:btmh:1220${'f'.repeat(64)}`],
    ['broken encoding', `magnet:?${BTIH}&dn=%E0%A4`],
    ['a parameter without a value', `magnet:?${BTIH}&dn`],
    ['a space', `magnet:?${BTIH}&dn=a b`],
    ['a fragment', `magnet:?${BTIH}#x`],
    ['too many parameters', `magnet:?${BTIH}${'&tr=x'.repeat(200)}`],
    ['too much text', `magnet:?${BTIH}&dn=${'x'.repeat(MAX_MAGNET_LENGTH)}`],
  ])('refuses %s', (_name, uri) => {
    expect(() => readMagnet(uri)).toThrow(expect.objectContaining({ code: 'INVALID_ARTIFACT' }));
  });

  it('keeps supported parameters and leaves out the others', () => {
    const { uri } = read(
      [
        BTIH,
        'dn=Paper+Lighthouse%20%C3%A9',
        'dn=second',
        'xl=1024',
        'so=0-2,4',
        'tr=udp%3A%2F%2Ftracker.example%3A6969',
        'tr.1=https%3A%2F%2Ftracker.example%2Fannounce%3Fa%3D1%26b%3D2',
        'tr=udp%3A%2F%2Ftracker.example%3A6969',
        'ws=https%3A%2F%2Fseed.example%2F',
        'x.pe=192.0.2.1:6881',
        'xs=https%3A%2F%2Fother.example%2Ffile.torrent',
        'as=https%3A%2F%2Fother.example%2Ffile',
        'kt=paper',
        'custom=1',
      ].join('&'),
    );
    expect([...new URLSearchParams(uri.slice(8))]).toEqual([
      ['xt', `urn:btih:${V1}`],
      ['dn', 'Paper Lighthouse é'],
      ['xl', '1024'],
      ['so', '0-2,4'],
      ['tr', 'udp://tracker.example:6969'],
      ['tr', 'https://tracker.example/announce?a=1&b=2'],
      ['ws', 'https://seed.example/'],
      ['x.pe', '192.0.2.1:6881'],
    ]);
  });

  it.each([
    'dn=%3Cb%3Ex%3C%2Fb%3E',
    'dn=%00',
    `dn=${'x'.repeat(501)}`,
    'xl=-1',
    'xl=01',
    'so=all',
    'tr=javascript%3Aalert(1)',
    'tr=file%3A%2F%2F%2Fetc%2Fpasswd',
    'tr=nothing',
    `tr=${encodeURIComponent(`https://t.example/${'x'.repeat(2048)}`)}`,
    'ws=udp%3A%2F%2Ftracker.example',
    'x.pe=nowhere',
  ])('leaves out %s without refusing the link', (parameter) => {
    expect(read(`${BTIH}&${parameter}`).uri).toBe(`magnet:?${BTIH}`);
  });

  it('stays within the length the SDK allows, although its own spelling may be longer', () => {
    // Every slash takes three characters in the new link.
    const trackers = Array.from(
      { length: 20 },
      (_, index) => `&tr=https://t${String(index)}.example${'/a'.repeat(180)}`,
    );
    const { uri } = read(BTIH + trackers.join(''));
    expect(uri.length).toBeLessThanOrEqual(MAX_MAGNET_LENGTH);
    expect(uri).toContain('t0.example');
    expect(uri).not.toContain('t19.example');
    expect(
      artifactSchema.safeParse({
        type: 'magnet',
        uri,
        category: 'movie',
        metadata: { name: 'x', description: null, bio: null, releaseDate: null },
        infoHash: V1,
        expiresAt: null,
      }).success,
    ).toBe(true);
  });
});
