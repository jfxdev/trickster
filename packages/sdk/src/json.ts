export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface JsonLimits {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  /**
   * UTF-8 size of the result as JSON. Counted while copying, and every value takes at least one
   * byte, so this also bounds how many values are visited.
   */
  readonly maxBytes: number;
}

export interface JsonRules {
  /** Returns the replacement text, or `undefined` to reject the value. */
  readonly text?: (value: string) => string | undefined;
  /** Returns why a key is not allowed, or `undefined` to accept it. */
  readonly keyIssue?: (key: string, depth: number) => string | undefined;
}

export type JsonResult =
  { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly issue: string };

const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

class JsonIssue extends Error {}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Validates untrusted data as bounded JSON and returns a deeply frozen copy. */
export function readBoundedJson(
  input: unknown,
  limits: JsonLimits,
  rules: JsonRules = {},
): JsonResult {
  let keys = 0;
  let bytes = 0;

  const spend = (count: number): void => {
    bytes += count;
    if (bytes > limits.maxBytes) throw new JsonIssue('value is too large');
  };
  const encodedLength = (value: string): number =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength;

  const readString = (value: string): string => {
    if (value.length > limits.maxStringLength) throw new JsonIssue('string is too long');
    if (rules.text === undefined) return value;
    const replacement = rules.text(value);
    if (replacement === undefined) throw new JsonIssue('string is not allowed');
    return replacement;
  };

  const read = (value: unknown, depth: number): JsonValue => {
    if (value === null || typeof value === 'boolean') {
      spend(String(value).length);
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new JsonIssue('number must be finite');
      spend(JSON.stringify(value).length);
      return value;
    }
    if (typeof value === 'string') {
      const text = readString(value);
      spend(encodedLength(text));
      return text;
    }
    if (typeof value !== 'object') throw new JsonIssue(`${typeof value} is not a JSON value`);
    if (depth > limits.maxDepth) throw new JsonIssue('nesting is too deep');

    if (Array.isArray(value)) {
      const { length } = value;
      if (length > limits.maxArrayLength) throw new JsonIssue('array is too long');
      // Brackets, and a comma between two items.
      spend(2 + Math.max(0, length - 1));
      // By index, because an iterator could yield something else than what was just counted.
      const list = value as readonly unknown[];
      return Object.freeze(Array.from({ length }, (_, index) => read(list[index], depth + 1)));
    }
    if (!isPlainObject(value)) throw new JsonIssue('only plain objects are allowed');

    spend(2);
    const copy: Record<string, JsonValue> = {};
    let first = true;
    for (const key of Object.keys(value)) {
      if (++keys > limits.maxKeys) throw new JsonIssue('too many keys');
      if (PROTOTYPE_KEYS.has(key)) throw new JsonIssue(`key "${key}" is not allowed`);
      const issue = rules.keyIssue?.(key, depth);
      if (issue !== undefined) throw new JsonIssue(issue);
      // The key, its colon, and a comma between two entries.
      spend(encodedLength(key) + (first ? 1 : 2));
      first = false;
      copy[key] = read((value as Record<string, unknown>)[key], depth + 1);
    }
    return Object.freeze(copy);
  };

  try {
    return { ok: true, value: read(input, 1) };
  } catch (error) {
    if (error instanceof JsonIssue) return { ok: false, issue: error.message };
    throw error;
  }
}
