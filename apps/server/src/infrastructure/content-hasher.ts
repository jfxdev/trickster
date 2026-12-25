import { createHash, hash } from 'node:crypto';
import type { ContentHasher } from '../application/ports.js';

const digest = (algorithm: string) => (bytes: Uint8Array) =>
  createHash(algorithm).update(bytes).digest('hex');

export const contentHasher: ContentHasher = Object.freeze({
  // Not a choice: BitTorrent version 1 identifies torrents by SHA-1.
  sha1: digest('sha1'),
  sha256: digest('sha256'),
  sha512: digest('sha512'),
  // In one step, and by way of a string: half the time of `createHash` for what a Merkle tree needs.
  sha256Bytes: (bytes: Uint8Array) => Buffer.from(hash('sha256', bytes, 'binary'), 'binary'),
});
