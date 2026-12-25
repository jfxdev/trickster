import { describe, expect, it } from 'vitest';
import { inspectTorrent } from '../../src/application/artifacts/torrent.js';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import { encode, hashOf, INFO, PIECE, pieces, sorted, torrentOf } from '../support/torrent.js';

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
