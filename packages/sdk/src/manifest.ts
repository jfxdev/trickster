import { z } from 'zod';
import { readBoundedJson, type JsonLimits, type JsonObject, type JsonValue } from './json.js';
import { categorySchema } from './metadata.js';
import { cachePolicySchema, paginationSchema, ratePolicySchema } from './policy.js';
import { displayText } from './text.js';
import { isExactVersion, isSdkRange } from './version.js';

export const MANIFEST_VERSION = 1;
export const TRANSPORTS = ['http', 'browser'] as const;
export type Transport = (typeof TRANSPORTS)[number];
/** Methods a scraper request may use. POST is for reads, such as a search form. */
export const HTTP_METHODS = ['GET', 'POST'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export const SEARCH_FIELDS = ['aliases', 'year', 'season', 'episode', 'language'] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];

export const providerIdSchema = z
  .string()
  .max(40)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/** Exact public-style DNS names only: no wildcards, ports, IP literals or local names. */
export function isExactHostname(host: string): boolean {
  if (host.length > 253 || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const labels = host.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /^[a-z]/.test(labels.at(-1) ?? '')
  );
}

const CONFIG_SCHEMA_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 12,
  maxKeys: 500,
  maxArrayLength: 200,
  maxStringLength: 2000,
  maxBytes: 32_768,
});
const REFERENCE_KEYS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

function hasRemoteReference(value: JsonValue): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]: [string, JsonValue]) =>
    REFERENCE_KEYS.has(key)
      ? typeof item !== 'string' || !item.startsWith('#')
      : hasRemoteReference(item),
  );
}

const configSchemaSchema = z.unknown().transform((input, context): JsonObject => {
  const result = readBoundedJson(input, CONFIG_SCHEMA_LIMITS);
  let issue = result.ok ? undefined : result.issue;
  if (result.ok) {
    const { value } = result;
    if (typeof value !== 'object' || value === null || (value as JsonObject)['type'] !== 'object') {
      issue = 'must be a JSON Schema with "type": "object"';
    } else if (hasRemoteReference(value)) {
      issue = 'only local "$ref" values are allowed';
    } else {
      return value as JsonObject;
    }
  }
  context.addIssue({ code: 'custom', message: issue ?? 'invalid schema' });
  return z.NEVER;
});

function uniqueList<T extends z.ZodType>(item: T, min: number, max: number) {
  return z
    .array(item)
    .min(min)
    .max(max)
    .refine((values) => new Set(values).size === values.length, 'must not contain duplicates')
    .readonly();
}

export const providerManifestSchema = z
  .strictObject({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: providerIdSchema,
    version: z.string().refine(isExactVersion, 'must be an exact SemVer version'),
    /** SDK versions this provider supports, as a bounded SemVer range. */
    sdk: z.string().refine(isSdkRange, 'must be a SemVer range with an upper bound'),
    categories: uniqueList(categorySchema, 1, 3),
    capabilities: z
      .strictObject({
        transports: uniqueList(z.enum(TRANSPORTS), 1, TRANSPORTS.length),
        httpMethods: uniqueList(z.enum(HTTP_METHODS), 1, HTTP_METHODS.length).default(['GET']),
        pagination: paginationSchema,
        searchFields: uniqueList(z.enum(SEARCH_FIELDS), 0, SEARCH_FIELDS.length),
      })
      .readonly(),
    allowedHosts: uniqueList(
      z.string().refine(isExactHostname, 'must be an exact hostname'),
      1,
      32,
    ),
    ratePolicy: ratePolicySchema,
    cachePolicy: cachePolicySchema,
    configSchema: configSchemaSchema,
    maintainers: z
      .array(
        z.strictObject({ name: displayText(100), contact: displayText(200).optional() }).readonly(),
      )
      .min(1)
      .max(10)
      .readonly(),
    deprecation: z
      .strictObject({
        since: z.iso.date(),
        message: displayText(500),
        removalDate: z.iso.date().optional(),
        replacementId: providerIdSchema.optional(),
      })
      .readonly()
      .optional(),
  })
  .readonly();

export type ProviderManifest = z.output<typeof providerManifestSchema>;
export type ProviderManifestInput = z.input<typeof providerManifestSchema>;
