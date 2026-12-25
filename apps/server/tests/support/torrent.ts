import { createHash } from 'node:crypto';

export type Encodable =
  number | string | Uint8Array | readonly Encodable[] | { readonly [key: string]: Encodable };

/** Keys are written in the order given, so that tests can also write what is not canonical. */
export function encode(value: Encodable): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${String(value)}e`);
  if (typeof value === 'string') return encode(Buffer.from(value));
  if (value instanceof Uint8Array) {
    return Buffer.concat([Buffer.from(`${String(value.length)}:`), value]);
  }
  const inside = Array.isArray(value)
    ? (value as readonly Encodable[]).map(encode)
    : Object.entries(value as Readonly<Record<string, Encodable>>).flatMap(([key, item]) => [
        encode(key),
        encode(item),
      ]);
  return Buffer.concat([
    Buffer.from(Array.isArray(value) ? 'l' : 'd'),
    ...inside,
    Buffer.from('e'),
  ]);
}

export const sorted = (fields: Readonly<Record<string, Encodable>>) =>
  Object.fromEntries(Object.entries(fields).sort(([one], [other]) => (one < other ? -1 : 1)));

export const PIECE = 16_384;
export const pieces = (count: number) => Buffer.alloc(count * 20, 7);
const leaf = (length: number) => ({
  '': { length, ...(length > 0 && { 'pieces root': Buffer.alloc(32, 9) }) },
});

/** Synthetic metadata of files that do not exist. */
export const INFO = {
  v1: { length: 20_000, name: 'reel.txt', 'piece length': PIECE, pieces: pieces(2) },
  v1Files: {
    files: [
      { length: 10_000, path: ['a', 'one.txt'] },
      { length: 0, path: ['two.txt'] },
    ],
    name: 'reel',
    'piece length': PIECE,
    pieces: pieces(1),
  },
  v2: {
    'file tree': { 'reel.txt': leaf(20_000) },
    'meta version': 2,
    name: 'reel.txt',
    'piece length': PIECE,
  },
  hybrid: {
    'file tree': { a: { 'one.txt': leaf(10_000) }, 'two.txt': leaf(5) },
    files: [
      { length: 10_000, path: ['a', 'one.txt'] },
      { attr: 'p', length: 6384, path: ['.pad', '6384'] },
      { length: 5, path: ['two.txt'] },
    ],
    'meta version': 2,
    name: 'reel',
    'piece length': PIECE,
    pieces: pieces(2),
  },
} as const;

export const torrentOf = (info: Encodable, more: Readonly<Record<string, Encodable>> = {}) =>
  encode(sorted({ announce: 'https://tracker.example/announce?passkey=hunter2', ...more, info }));

export const hashOf = (algorithm: 'sha1' | 'sha256', info: Encodable) =>
  createHash(algorithm).update(encode(info)).digest('hex');
