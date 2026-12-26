import { readBoundedJson, type JsonObject } from '@trickstarr/sdk';
import { Ajv2020 } from 'ajv/dist/2020.js';
import ajvFormats from 'ajv-formats';
import type { ConfigResult, ConfigValidator } from '../application/ports.js';

const CONFIG_LIMITS = {
  maxDepth: 12,
  maxKeys: 500,
  maxArrayLength: 500,
  maxStringLength: 4096,
  maxBytes: 65_536,
};

function validate(schema: JsonObject, config: unknown): ConfigResult {
  const bounded = readBoundedJson(config, CONFIG_LIMITS);
  if (!bounded.ok) return { ok: false, issues: [bounded.issue] };

  // A fresh instance per schema keeps `$id` values from different providers apart.
  const ajv = new Ajv2020({
    allErrors: true,
    useDefaults: true,
    strictTypes: false,
    strictTuples: false,
    logger: false,
  });
  ajvFormats.default(ajv);

  let check;
  try {
    check = ajv.compile(schema);
  } catch {
    return { ok: false, issues: ['configuration schema cannot be compiled'] };
  }
  const value = structuredClone(bounded.value) as JsonObject;
  if (!check(value)) {
    // Only paths and rules: values may be sensitive.
    const issues = (check.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`);
    return { ok: false, issues };
  }
  const frozen = readBoundedJson(value, CONFIG_LIMITS);
  return frozen.ok
    ? { ok: true, value: frozen.value as JsonObject }
    : { ok: false, issues: [frozen.issue] };
}

export const ajvConfigValidator: ConfigValidator = Object.freeze({ validate });
