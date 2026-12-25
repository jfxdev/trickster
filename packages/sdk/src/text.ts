import { z } from 'zod';

// Control characters other than tab and newline, bidirectional overrides and the byte order mark.
const UNSAFE_CHARACTERS =
  // eslint-disable-next-line no-control-regex -- removing control characters is the purpose
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const HTML_MARKUP = /<\/?[a-z][^<>]*>|<!--|<!doctype|<\?xml/i;

/** Normalizes display text: NFC, no control or bidirectional characters, trimmed. */
export function sanitizeText(value: string): string {
  return value.normalize('NFC').replace(UNSAFE_CHARACTERS, '').trim();
}

export function containsHtml(value: string): boolean {
  return HTML_MARKUP.test(value);
}

/** Non-empty, sanitized, markup-free text of bounded length. */
export function displayText(maxLength: number) {
  return z
    .string()
    .max(maxLength * 2)
    .transform(sanitizeText)
    .pipe(
      z
        .string()
        .min(1)
        .max(maxLength)
        .refine((value) => !containsHtml(value), 'must not contain HTML'),
    );
}
