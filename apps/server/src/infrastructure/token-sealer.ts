import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { TokenSealer } from '../application/ports.js';

const CIPHER = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SealerKeys {
  /** 32 bytes each. */
  readonly encryption: Buffer;
  readonly digest: Buffer;
}

/** Authenticated encryption: a token can neither be changed nor read by whoever holds it. */
export function createTokenSealer(keys: SealerKeys): TokenSealer {
  return Object.freeze({
    seal: (text: string) => {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(CIPHER, keys.encryption, nonce);
      const sealed = [nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()];
      return Buffer.concat(sealed).toString('base64url');
    },
    open: (token: string) => {
      // Decoding skips foreign characters, which would let one token be written in many ways.
      if (!/^[\w-]+$/.test(token)) return undefined;
      const bytes = Buffer.from(token, 'base64url');
      if (bytes.length <= NONCE_BYTES + TAG_BYTES) return undefined;
      const decipher = createDecipheriv(CIPHER, keys.encryption, bytes.subarray(0, NONCE_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
      try {
        const text = decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES));
        return Buffer.concat([text, decipher.final()]).toString('utf8');
      } catch {
        return undefined;
      }
    },
    digest: (text: string) => createHmac('sha256', keys.digest).update(text).digest('base64url'),
  });
}
