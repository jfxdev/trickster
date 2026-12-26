import { readBoundedJson, type JsonObject } from '@trickstarr/sdk';
import { Ajv2020 } from 'ajv/dist/2020.js';
import ajvFormats from 'ajv-formats';

export type ConfigResult =
  | { readonly ok: true; readonly value: JsonObject }
  | { readonly ok: false; readonly issues: readonly string[] };

const CONFIG_LIMITS = {
  maxDepth: 12,
  maxKeys: 500,
  maxArrayLength: 500,
  maxStringLength: 4096,
  maxBytes: 65_536,
};

/** Validates provider configuration the way the server does, applying schema defaults. */
export function validateConfig(schema: JsonObject, config: unknown): ConfigResult {
  const bounded = readBoundedJson(config, CONFIG_LIMITS);
  if (!bounded.ok) return { ok: false, issues: [bounded.issue] };

  const ajv = new Ajv2020({
    allErrors: true,
    useDefaults: true,
    strictTypes: false,
    strictTuples: false,
    logger: false,
  });
  ajvFormats.default(ajv);

  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (error) {
    return { ok: false, issues: [`configuration schema is invalid: ${(error as Error).message}`] };
  }
  const value = structuredClone(bounded.value) as JsonObject;
  if (validate(value)) {
    const frozen = readBoundedJson(value, CONFIG_LIMITS);
    if (frozen.ok) return { ok: true, value: frozen.value as JsonObject };
    return { ok: false, issues: [frozen.issue] };
  }
  return {
    ok: false,
    issues: (validate.errors ?? []).map(
      (issue) => `${issue.instancePath === '' ? '/' : issue.instancePath} ${issue.message ?? ''}`,
    ),
  };
}
