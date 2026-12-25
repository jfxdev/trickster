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
        // Byte strings, with one character for each byte.
        encode(Buffer.from(key, 'latin1')),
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
const sha256 = (...parts: readonly Uint8Array[]): Buffer =>
  createHash('sha256').update(Buffer.concat(parts)).digest();

/**
 * Root of a Merkle tree as BEP 52 defines it: blocks of 16 KiB, and hashes of zeros up to a power of two.
 * Written down naively, so that it can judge the code that is not.
 */
export function merkleRoot(hashes: readonly Buffer[], leavesPerHash = 1): Buffer {
  let padding: Buffer = Buffer.alloc(32);
  for (let leaves = 1; leaves < leavesPerHash; leaves *= 2) padding = sha256(padding, padding);
  let level: Buffer[] = [...hashes];
  while (!Number.isInteger(Math.log2(level.length))) level.push(padding);
  while (level.length > 1) {
    level = level.flatMap((left, index) =>
      index % 2 === 0 ? [sha256(left, level[index + 1] as Buffer)] : [],
    );
  }
  return level[0] as Buffer;
}

/** Root and piece hashes of a file, computed from its content. */
export function hashFile(content: Buffer, pieceBytes: number = PIECE) {
  const blocks: Buffer[] = [];
  for (let at = 0; at < content.length; at += PIECE) {
    blocks.push(sha256(content.subarray(at, at + PIECE)));
  }
  const perPiece = pieceBytes / PIECE;
  const layer: Buffer[] = [];
  for (let at = 0; at < blocks.length; at += perPiece) {
    const piece = blocks.slice(at, at + perPiece);
    while (piece.length < perPiece) piece.push(Buffer.alloc(32));
    layer.push(merkleRoot(piece));
  }
  return { root: merkleRoot(blocks), layer: Buffer.concat(layer) };
}

const REEL = hashFile(Buffer.alloc(20_000, 'reel'));
const leaf = (length: number, root: Buffer = Buffer.alloc(32, 9)) => ({
  '': { length, ...(length > 0 && { 'pieces root': root }) },
});
/** Of the only file in `INFO` that is longer than a piece. */
export const REEL_LAYERS = { [REEL.root.toString('latin1')]: REEL.layer };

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
    'file tree': { 'reel.txt': leaf(20_000, REEL.root) },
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

/** Adds the piece hashes of `INFO.v2` to what has its files. */
export const torrentOf = (info: Encodable, more: Readonly<Record<string, Encodable>> = {}) =>
  encode(
    sorted({
      announce: 'https://tracker.example/announce?passkey=hunter2',
      ...((info as { 'file tree'?: unknown })['file tree'] === INFO.v2['file tree'] && {
        'piece layers': REEL_LAYERS,
      }),
      ...more,
      info,
    }),
  );

export const hashOf = (algorithm: 'sha1' | 'sha256', info: Encodable) =>
  createHash(algorithm).update(encode(info)).digest('hex');
