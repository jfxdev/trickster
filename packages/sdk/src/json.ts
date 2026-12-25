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

  const readString = (value: string): string => {
    if (value.length > limits.maxStringLength) throw new JsonIssue('string is too long');
    if (rules.text === undefined) return value;
    const replacement = rules.text(value);
    if (replacement === undefined) throw new JsonIssue('string is not allowed');
    return replacement;
  };

  const read = (value: unknown, depth: number): JsonValue => {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new JsonIssue('number must be finite');
      return value;
    }
    if (typeof value === 'string') return readString(value);
    if (typeof value !== 'object') throw new JsonIssue(`${typeof value} is not a JSON value`);
    if (depth > limits.maxDepth) throw new JsonIssue('nesting is too deep');

    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayLength) throw new JsonIssue('array is too long');
      return Object.freeze(Array.from(value, (item: unknown) => read(item, depth + 1)));
    }
    if (!isPlainObject(value)) throw new JsonIssue('only plain objects are allowed');

    const copy: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (++keys > limits.maxKeys) throw new JsonIssue('too many keys');
      if (PROTOTYPE_KEYS.has(key)) throw new JsonIssue(`key "${key}" is not allowed`);
      const issue = rules.keyIssue?.(key, depth);
      if (issue !== undefined) throw new JsonIssue(issue);
      copy[key] = read(item, depth + 1);
    }
    return Object.freeze(copy);
  };

  try {
    const value = read(input, 1);
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > limits.maxBytes) {
      return { ok: false, issue: 'value is too large' };
    }
    return { ok: true, value };
  } catch (error) {
    if (error instanceof JsonIssue) return { ok: false, issue: error.message };
    throw error;
  }
}
