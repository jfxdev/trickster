import { describe, expect, it } from 'vitest';
import { inspectTorrent } from '../../src/application/artifacts/torrent.js';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import {
  encode,
  hashFile,
  hashOf,
  INFO,
  PIECE,
  pieces,
  sorted,
  torrentOf,
} from '../support/torrent.js';

const inspect = (bytes: Uint8Array) => inspectTorrent(bytes, contentHasher);
const { v1, v1Files, v2, hybrid } = INFO;

describe('torrent metadata', () => {
  it('computes the info hash that other programs compute', () => {
    // From `sha1sum` over the bytes between "4:info" and the final "e".
    const text = 'd4:infod6:lengthi1e4:name1:a12:piece lengthi1e6:pieces20:01234567890123456789ee';
    expect(inspect(Buffer.from(text))).toEqual({
      v1: '3d05fa704cd75f57cea2c3215d0f1ac2820a3b9e',
      v2: null,
    });
  });

  it.each([
    ['version 1 with one file', v1, true, false],
    ['version 1 with several files', v1Files, true, false],
    ['version 2', v2, false, true],
    ['a hybrid', hybrid, true, true],
    ['an empty file', { ...v1, length: 0, pieces: '' }, true, false],
  ])('identifies %s', (_name, info, first, second) => {
    expect(inspect(torrentOf(info))).toEqual({
      v1: first ? hashOf('sha1', info) : null,
      v2: second ? hashOf('sha256', info) : null,
    });
  });

  it('hashes unknown fields of the info dictionary, and nothing outside of it', () => {
    const extended = sorted({ ...v1, private: 1, 'x-custom': ['anything'] });
    expect(inspect(torrentOf(extended)).v1).toBe(hashOf('sha1', extended));
    expect(inspect(torrentOf(extended)).v1).not.toBe(hashOf('sha1', v1));
    expect(inspect(torrentOf(v1, { comment: 'x', 'url-list': 'http://10.0.0.1/' }))).toEqual(
      inspect(torrentOf(v1)),
    );
  });

  const files = (...list: readonly object[]) => ({ ...v1Files, files: list });
  const tree = (value: object) => ({ ...v2, 'file tree': value });
  it.each<[string, object]>([
    ['no name', { length: 1, 'piece length': PIECE, pieces: pieces(1) }],
    ['a name that is no string', { ...v1, name: 1 }],
    ['a name that leaves the directory', { ...v1, name: '..' }],
    ['a name with a separator', { ...v1, name: 'a/b' }],
    ['a name that is too long', { ...v1, name: 'n'.repeat(1025) }],
    ['no piece length', { length: 1, name: 'a', pieces: pieces(1) }],
    ['a negative piece length', { ...v1, 'piece length': -1 }],
    ['no pieces', { length: 1, name: 'a', 'piece length': PIECE }],
    ['a broken piece hash', { ...v1, pieces: Buffer.alloc(39) }],
    ['too few pieces', { ...v1, pieces: pieces(1) }],
    ['a negative length', { ...v1, length: -1 }],
    ['neither a length nor files', { name: 'a', 'piece length': PIECE, pieces: pieces(1) }],
    ['both a length and files', sorted({ ...v1, files: v1Files.files })],
    ['no file', files()],
    ['a file that is no dictionary', { ...v1Files, files: [1] }],
    ['a file without a length', files({ path: ['a'] })],
    ['a file without a path', files({ length: 1 })],
    ['a path that is no text', files({ length: 1, path: [1] })],
    ['a path that leaves the directory', files({ length: 1, path: ['..', 'a'] })],
    ['the same file twice', files({ length: 1, path: ['a'] }, { length: 1, path: ['a'] })],
    [
      'sizes that add up to too much',
      files(
        { length: Number.MAX_SAFE_INTEGER, path: ['a'] },
        { length: Number.MAX_SAFE_INTEGER, path: ['b'] },
      ),
    ],
    ['a file tree without a version', { 'file tree': v2['file tree'], ...v1 }],
    ['version 2 without a file tree', { 'meta version': 2, name: 'a', 'piece length': PIECE }],
    ['small pieces in version 2', { ...v2, 'piece length': 1024 }],
    ['uneven pieces in version 2', { ...v2, 'piece length': PIECE + 1 }],
    ['uneven pieces of a size where rounding hides it', { ...v2, 'piece length': 2 ** 50 + 1 }],
    ['an empty file tree', tree({})],
    ['a file without a name', tree(v2['file tree']['reel.txt'])],
    [
      'a file that is a directory too',
      tree({ a: { '': { length: 0 }, b: { '': { length: 0 } } } }),
    ],
    ['a tree entry that is no dictionary', tree({ a: 1 })],
    ['a tree that leaves the directory', tree({ '..': { '': { length: 0 } } })],
    ['no root of the pieces', tree({ a: { '': { length: 1 } } })],
    ['a short root of the pieces', tree({ a: { '': { length: 1, 'pieces root': 'short' } } })],
    ['a hybrid whose versions differ', { ...hybrid, 'file tree': v2['file tree'] }],
  ])('refuses %s', (_name, info) => {
    expect(() => inspect(torrentOf(info as never))).toThrow(
      expect.objectContaining({ code: 'INVALID_ARTIFACT' }),
    );
  });

  it('refuses a version it does not know, instead of guessing', () => {
    expect(() => inspect(torrentOf({ ...v2, 'meta version': 3 }))).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_ARTIFACT' }),
    );
  });

  it.each([
    ['a web page', Buffer.from('<html>not a torrent</html>')],
    ['another value', encode(['info'])],
    ['no info', encode({ announce: 'x' })],
    ['info that is no dictionary', encode({ info: 'x' })],
    ['cut-off metadata', torrentOf(v1).subarray(0, -1)],
    ['data after the end', Buffer.concat([torrentOf(v1), Buffer.from('x')])],
  ])('refuses %s', (_name, bytes) => {
    expect(() => inspect(bytes)).toThrow(expect.objectContaining({ code: 'INVALID_ARTIFACT' }));
  });

  it('never repeats what it has read in an error', () => {
    let message = '';
    try {
      inspect(torrentOf({ ...v1, name: 'secret/name' }));
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('path component');
    expect(message).not.toMatch(/secret|hunter2/);
  });
});

describe('a hybrid that another program has written', () => {
  // libtorrent 2.1.3, for two synthetic files: `reel/a/über.bin` with 170,000 bytes, byte i being
  // i * 7 mod 251, and `reel/note.txt` with the text "synthetic".
  const torrent = Buffer.from(
    [
      'ZDEzOmNyZWF0aW9uIGRhdGVpMTc5ODIxNzc2M2U0OmluZm9kOTpmaWxlIHRyZWVkMTphZDk6w7xiZXIuYmluZDA6ZDY6',
      'bGVuZ3RoaTE3MDAwMGUxMTpwaWVjZXMgcm9vdDMyOge21ehBhO/EvUtQft+Pkap+xG4X6oP4ykJzpcNv/JLmZWVlODpu',
      'b3RlLnR4dGQwOmQ2Omxlbmd0aGk5ZTExOnBpZWNlcyByb290MzI6s8wEdbt4pQJgmIWOmIms9mbTEGLVE9MDMU7KMdNu',
      'cvJlZWU1OmZpbGVzbGQ2Omxlbmd0aGkxNzAwMDBlNDpwYXRobDE6YTk6w7xiZXIuYmluZWVkNDphdHRyMTpwNjpsZW5n',
      'dGhpMjY2MDhlNDpwYXRobDQ6LnBhZDU6MjY2MDhlZWQ2Omxlbmd0aGk5ZTQ6cGF0aGw4Om5vdGUudHh0ZWVkNDphdHRy',
      'MTpwNjpsZW5ndGhpMzI3NTllNDpwYXRobDQ6LnBhZDU6MzI3NTllZWUxMjptZXRhIHZlcnNpb25pMmU0Om5hbWU0OnJl',
      'ZWwxMjpwaWVjZSBsZW5ndGhpMzI3NjhlNjpwaWVjZXMxNDA6QWiSMjuh0ooWUyLD2U4/YG9hLeq0R2SIlvZe2hEqKjL7',
      '6yD5FNoI/aYGe4rjKlA17qDCQl3rjd4eu6T8zytnUc4YHuaNBv58DPWc1HOMZLABNG/PLlDtqOPnxLRCEMTOO3n+iqYU',
      'aSknKCTqEHwxFNPJW4I2f4ludHOBnD2hjsNkOSZIrfsZugjHyONlMTI6cGllY2UgbGF5ZXJzZDMyOge21ehBhO/EvUtQ',
      'ft+Pkap+xG4X6oP4ykJzpcNv/JLmMTkyOpag3V8A90QYk+Y79iwD2NlEkhSqrNnOPmA7WBJZhNPjbAnufrFEu7jkUeHH',
      '0D6yUvHSP26PvVg095E4srtSvg2jvnJNTom3lKHjlsB0EOV0dbk4fuyrUif3hCy+38KlTYz8WBabriRI+aFiQKIE5CeC',
      '/ptI8Tv8x1WpBU9XPrOWiyFsg0M39E9dTXtSRLRORUNVRqZxTdCIWkWcJZU0whDJLoybwqqQIGmFowXB2JCX8Nq3xGvF',
      'TihHr2DPIlD9ZGVl',
    ].join(''),
    'base64',
  );

  it('has the hashes which that program computed', () => {
    expect(inspect(torrent)).toEqual({
      v1: 'd015a66fe34dc88ae222823531d4e47721f93210',
      v2: '9907d9d133d58d4ebca0f2287f7966ec01193ceb31a1f24ba20c096ed6d0d7c5',
    });
  });

  it('has the piece layers which the tests compute', () => {
    const { root, layer } = hashFile(
      Buffer.from(Array.from({ length: 170_000 }, (_, index) => (index * 7) % 251)),
      2 * PIECE,
    );
    expect(
      torrent.includes(Buffer.concat([Buffer.from('32:'), root, Buffer.from('192:'), layer])),
    ).toBe(true);
  });

  it('is refused once a single bit of its piece layers has changed', () => {
    const changed = Buffer.from(torrent);
    const at = changed.lastIndexOf('192:') + 100;
    changed[at] = (changed[at] ?? 0) ^ 1;
    expect(() => inspect(changed)).toThrow('"pieces root"');
  });
});

describe('piece layers', () => {
  const PIECES = 4 * PIECE;
  const content = (length: number, fill = 'reel') => Buffer.alloc(length, fill);
  type Files = Readonly<Record<string, { length: number; root: Buffer }>>;
  const infoOf = (files: Files, pieceBytes = PIECES) => ({
    'file tree': Object.fromEntries(
      Object.entries(files).map(([name, { length, root }]) => [
        name,
        { '': { length, 'pieces root': root } },
      ]),
    ),
    'meta version': 2,
    name: 'reel',
    'piece length': pieceBytes,
  });
  const layered = (files: Files, layers: Readonly<Record<string, Buffer>>) =>
    torrentOf(infoOf(files), { 'piece layers': sorted(layers) });
  const key = (root: Buffer) => root.toString('latin1');
  const refused = (bytes: Uint8Array) => {
    expect(() => inspect(bytes)).toThrow(expect.objectContaining({ code: 'INVALID_ARTIFACT' }));
  };

  it.each([
    ['two pieces', 2 * PIECES],
    ['a last piece of one byte', PIECES + 1],
    ['a last piece of some blocks', 2 * PIECES + 2 * PIECE + 7],
    ['an odd number of pieces on several levels', 11 * PIECES - 5],
  ])('are checked for a file with %s', (_name, length) => {
    const { root, layer } = hashFile(content(length), PIECES);
    const files = { a: { length, root } };
    expect(layer).toHaveLength(Math.ceil(length / PIECES) * 32);
    expect(inspect(layered(files, { [key(root)]: layer }))).toEqual({
      v1: null,
      v2: hashOf('sha256', infoOf(files)),
    });
    // Every single hash counts.
    for (let at = 0; at < layer.length; at += 32) {
      const changed = Buffer.from(layer);
      changed[at] = (changed[at] ?? 0) ^ 1;
      refused(layered(files, { [key(root)]: changed }));
    }
  });

  it('are not needed for files of one piece, and shared by equal files', () => {
    const long = hashFile(content(3 * PIECES), PIECES);
    const other = hashFile(content(2 * PIECES, 'other'), PIECES);
    const files = {
      a: { length: 3 * PIECES, root: long.root },
      b: { length: PIECES, root: hashFile(content(PIECES), PIECES).root },
      c: { length: 3 * PIECES, root: long.root },
      d: { length: 2 * PIECES, root: other.root },
    };
    const layers = { [key(long.root)]: long.layer, [key(other.root)]: other.layer };
    expect(inspect(layered(files, layers)).v2).toMatch(/^[0-9a-f]{64}$/);
  });

  it('are checked for hybrids too', () => {
    const { root, layer } = hashFile(content(20_000));
    const info = {
      ...v1,
      'file tree': infoOf({ 'reel.txt': { length: 20_000, root } })['file tree'],
    };
    const both = sorted({ ...info, 'meta version': 2 });
    expect(inspect(torrentOf(both, { 'piece layers': { [key(root)]: layer } }))).toEqual({
      v1: hashOf('sha1', both),
      v2: hashOf('sha256', both),
    });
    refused(torrentOf(both));
  });

  const { root, layer } = hashFile(content(3 * PIECES), PIECES);
  const file = { a: { length: 3 * PIECES, root } };
  it.each<[string, Uint8Array]>([
    ['are missing', torrentOf(infoOf(file))],
    ['lack a file', layered(file, {})],
    ['are no dictionary', torrentOf(infoOf(file), { 'piece layers': 'x' })],
    ['hold what is no string', torrentOf(infoOf(file), { 'piece layers': { [key(root)]: 1 } })],
    ['are too short', layered(file, { [key(root)]: layer.subarray(32) })],
    ['are too long', layered(file, { [key(root)]: Buffer.concat([layer, layer]) })],
    ['are cut within a hash', layered(file, { [key(root)]: layer.subarray(1) })],
    [
      'belong to another file',
      layered(file, { [key(root)]: hashFile(content(3 * PIECES, 'x'), PIECES).layer }),
    ],
    // A tree of the same root, but with the padding written out.
    [
      'include what lies past the end',
      layered(file, {
        [key(root)]: Buffer.concat([layer, hashFile(Buffer.alloc(PIECES), PIECES).root]),
      }),
    ],
    ['name no file', layered(file, { [key(root)]: layer, [key(Buffer.alloc(32, 1))]: layer })],
    ['are there without need', layered({ a: { length: 1, root } }, { [key(root)]: layer })],
    [
      'belong to files of different sizes',
      layered({ ...file, b: { length: 2 * PIECES, root } }, { [key(root)]: layer }),
    ],
  ])('are refused if they %s', (_name, bytes) => {
    refused(bytes);
  });

  it('take no more work than one hash for each piece, and some padding', () => {
    let hashes = 0;
    const counting = {
      ...contentHasher,
      sha256Bytes: (bytes: Uint8Array) => {
        hashes += 1;
        return contentHasher.sha256Bytes(bytes);
      },
    };
    const count = 1000;
    const pieceBytes = 2 ** 40;
    // The root is wrong, which is found out only after all of the work.
    const info = infoOf({ a: { length: count * pieceBytes, root } }, pieceBytes);
    const bytes = torrentOf(info, { 'piece layers': { [key(root)]: Buffer.alloc(count * 32) } });
    expect(() => inspectTorrent(bytes, counting)).toThrow('"pieces root"');
    expect(hashes).toBeLessThanOrEqual(count + 2 * Math.log2(pieceBytes));
  });
});
