import { invalid } from './problem.js';

/** Enough for a deep directory tree, and far from exhausting the stack. */
export const MAX_DEPTH = 64;
/** Strings, numbers, lists and dictionaries. Bounds the memory that small values add up to. */
export const MAX_VALUES = 250_000;
export const MAX_KEY_BYTES = 1024;

const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;
const COLON = 0x3a;
const MINUS = 0x2d;
const DICTIONARY = 0x64; // d
const END = 0x65; // e
const INTEGER = 0x69; // i
const LIST = 0x6c; // l

export type BencodeValue =
  | { readonly type: 'integer'; readonly value: number }
  /** A view of the input, not a copy. */
  | { readonly type: 'string'; readonly bytes: Uint8Array }
  | { readonly type: 'list'; readonly items: readonly BencodeValue[] }
  | BencodeDictionary;

export interface BencodeDictionary {
  readonly type: 'dictionary';
  /** Keys are byte strings, with one character for each byte. */
  readonly entries: ReadonlyMap<string, BencodeValue>;
  /** The dictionary exactly as it was written. A view of the input. */
  readonly source: Uint8Array;
}

/** One character for each byte, so that comparing the text compares the bytes. */
export function byteText(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

/**
 * Reads exactly one value. Accepts only the canonical form: no leading zeros, keys sorted and
 * unique, nothing after the end. Two programs can therefore not read the same bytes differently.
 */
export function readBencode(input: Uint8Array): BencodeValue {
  let at = 0;
  let values = 0;

  /** Decimal digits up to `end`, which is skipped. */
  const readDigits = (end: number): number => {
    const start = at;
    let value = 0;
    for (;;) {
      const byte = input[at];
      if (byte === end && at > start) break;
      if (byte === undefined || byte < DIGIT_0 || byte > DIGIT_9) invalid('malformed number');
      if (value === 0 && at > start) invalid('number has a leading zero');
      value = value * 10 + (byte - DIGIT_0);
      if (!Number.isSafeInteger(value)) invalid('number is too large');
      at += 1;
    }
    at += 1;
    return value;
  };

  const readInteger = (): number => {
    at += 1;
    if (input[at] !== MINUS) return readDigits(END);
    at += 1;
    const value = readDigits(END);
    if (value === 0) invalid('negative zero');
    return -value;
  };

  const readString = (): Uint8Array => {
    const length = readDigits(COLON);
    if (length > input.length - at) invalid('string exceeds the input');
    const bytes = input.subarray(at, at + length);
    at += length;
    return bytes;
  };

  const readDictionary = (depth: number): BencodeDictionary => {
    const start = at;
    at += 1;
    const entries = new Map<string, BencodeValue>();
    let previous: string | undefined;
    while (input[at] !== END) {
      const bytes = readString();
      if (bytes.length > MAX_KEY_BYTES) invalid('dictionary key is too long');
      const key = byteText(bytes);
      if (previous !== undefined && key <= previous) invalid('keys are not sorted and unique');
      previous = key;
      entries.set(key, readValue(depth + 1));
    }
    at += 1;
    return { type: 'dictionary', entries, source: input.subarray(start, at) };
  };

  const readList = (depth: number): BencodeValue => {
    at += 1;
    const items: BencodeValue[] = [];
    while (input[at] !== END) items.push(readValue(depth + 1));
    at += 1;
    return { type: 'list', items };
  };

  const readValue = (depth: number): BencodeValue => {
    if (depth > MAX_DEPTH) invalid('nesting is too deep');
    if (++values > MAX_VALUES) invalid('too many values');
    switch (input[at]) {
      case undefined:
        return invalid('unexpected end');
      case INTEGER:
        return { type: 'integer', value: readInteger() };
      case LIST:
        return readList(depth);
      case DICTIONARY:
        return readDictionary(depth);
      default:
        return { type: 'string', bytes: readString() };
    }
  };

  const value = readValue(1);
  if (at !== input.length) invalid('data after the end');
  return value;
}
