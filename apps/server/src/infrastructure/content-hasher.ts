import { createHash } from 'node:crypto';
import type { ContentHasher } from '../application/ports.js';

const digest = (algorithm: string) => (bytes: Uint8Array) =>
  createHash(algorithm).update(bytes).digest('hex');

export const contentHasher: ContentHasher = Object.freeze({
  // Not a choice: BitTorrent version 1 identifies torrents by SHA-1.
  sha1: digest('sha1'),
  sha256: digest('sha256'),
});
