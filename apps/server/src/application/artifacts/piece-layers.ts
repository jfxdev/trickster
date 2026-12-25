import type { ContentHasher } from '../ports.js';
import { byteText, type BencodeDictionary } from './bencode.js';
import { invalid } from './problem.js';

const HASH_BYTES = 32;
/** The leaves of every Merkle tree of version 2 cover this much of a file. */
export const BLOCK_BYTES = 16 * 1024;

/** A file of version 2 that is not empty. */
export interface HashedFile {
  readonly size: number;
  /** Root of its Merkle tree, 32 bytes. */
  readonly root: Uint8Array;
}

type Hash = ContentHasher['sha256Bytes'];

/** Root of a subtree that covers nothing but the space after the end of a file, by height. */
function createPadding(hash: Hash): (height: number) => Uint8Array {
  const roots: Uint8Array[] = [new Uint8Array(HASH_BYTES)];
  return (height) => {
    let root = roots.at(-1) as Uint8Array;
    while (roots.length <= height) {
      root = hash(joined(root, root));
      roots.push(root);
    }
    return roots[height] as Uint8Array;
  };
}

function joined(left: Uint8Array, right: Uint8Array): Uint8Array {
  const pair = new Uint8Array(2 * HASH_BYTES);
  pair.set(left);
  pair.set(right, HASH_BYTES);
  return pair;
}

/** Takes at most one hash for each hash in the layer, and one more for each level above it. */
function rootOf(
  layer: Uint8Array,
  pieceHeight: number,
  hash: Hash,
  padding: (height: number) => Uint8Array,
): Uint8Array {
  let level = layer;
  for (let height = pieceHeight; level.length > HASH_BYTES; height += 1) {
    const above = new Uint8Array(Math.ceil(level.length / (2 * HASH_BYTES)) * HASH_BYTES);
    for (let at = 0; at < above.length; at += HASH_BYTES) {
      const pair = level.subarray(2 * at, 2 * (at + HASH_BYTES));
      // Only the last one can lack its other half, which then lies past the end of the file.
      above.set(hash(pair.length > HASH_BYTES ? pair : joined(pair, padding(height))), at);
    }
    level = above;
  }
  return level;
}

/**
 * Checks that the piece hashes lead to the roots in `info` (BEP 52). They are not part of what the info
 * hash covers, so anybody on the way could have replaced them. A file of one piece has none, because
 * its root is the hash of that piece.
 */
export function checkPieceLayers(
  layers: BencodeDictionary | undefined,
  files: readonly HashedFile[],
  pieceBytes: number,
  hash: Hash,
): void {
  const pieceHeight = Math.log2(pieceBytes / BLOCK_BYTES);
  const padding = createPadding(hash);
  /** Lengths of the layers that have been found correct. Equal files share one. */
  const checked = new Map<string, number>();
  for (const { size, root } of files) {
    if (size <= pieceBytes) continue;
    const key = byteText(root);
    const length = Math.ceil(size / pieceBytes) * HASH_BYTES;
    const known = checked.get(key);
    if (known === undefined) {
      const layer = layers?.entries.get(key) ?? invalid('a file has no "piece layers"');
      if (layer.type !== 'string') return invalid('"piece layers" is malformed');
      if (layer.bytes.length !== length) invalid('"piece layers" do not match the size of a file');
      const found = rootOf(layer.bytes, pieceHeight, hash, padding);
      if (!root.every((byte, index) => byte === found[index])) {
        invalid('"piece layers" do not lead to "pieces root"');
      }
      checked.set(key, length);
    } else if (known !== length) {
      invalid('files of different sizes have the same "pieces root"');
    }
  }
  // Nobody could tell what they are for.
  if ((layers?.entries.size ?? 0) !== checked.size) invalid('"piece layers" of no file');
}
