import { createHmac, timingSafeEqual } from 'node:crypto';
import type { KeyedDigest } from '../application/ports.js';

export function createKeyedDigest(key: Buffer): KeyedDigest {
  const digest = (text: string) => createHmac('sha256', key).update(text).digest();
  return Object.freeze<KeyedDigest>({
    of: (text) => digest(text).toString('hex'),
    matches: (text, candidate) =>
      // Decoding would skip foreign characters, and so accept many spellings.
      /^[0-9a-f]{64}$/.test(candidate) &&
      timingSafeEqual(digest(text), Buffer.from(candidate, 'hex')),
  });
}
