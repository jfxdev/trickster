import { z } from 'zod';
import { readBoundedJson, type JsonLimits, type JsonObject } from './json.js';
import { containsHtml, displayText, sanitizeText } from './text.js';

export const CATEGORIES = ['movie', 'series', 'game'] as const;
export const categorySchema = z.enum(CATEGORIES);
export type Category = (typeof CATEGORIES)[number];

export const yearSchema = z.int().min(1870).max(2200);
const countSchema = z.int().min(0);

export const ATTRIBUTE_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 200,
  maxArrayLength: 200,
  maxStringLength: 2000,
  maxBytes: 16_384,
});

// Canonical fields have one home. Repeating them in `attributes` would allow conflicting values.
const CANONICAL_KEYS = new Set([
  'category',
  'name',
  'title',
  'description',
  'bio',
  'releaseDate',
  'infoHash',
  'sizeBytes',
  'size',
  'seeders',
  'ref',
  'providerId',
]);

const CREDENTIAL_KEYS = new Set([
  'password',
  'passwd',
  'passkey',
  'secret',
  'clientsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'authorization',
  'cookie',
  'setcookie',
  'sessionid',
]);

function attributeKeyIssue(key: string, depth: number): string | undefined {
  if (key.length === 0 || key.length > 100 || sanitizeText(key) !== key || containsHtml(key)) {
    return 'attribute key is malformed';
  }
  if (depth === 1 && CANONICAL_KEYS.has(key)) return `"${key}" is a canonical field`;
  const leaf = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  if (CREDENTIAL_KEYS.has(leaf.replaceAll(/[^a-z0-9]/g, ''))) return `"${key}" names a credential`;
  return undefined;
}

export const attributesSchema = z.unknown().transform((input, context): JsonObject => {
  const result = readBoundedJson(input, ATTRIBUTE_LIMITS, {
    text: (value) => (containsHtml(value) ? undefined : sanitizeText(value)),
    keyIssue: attributeKeyIssue,
  });
  if (result.ok && typeof result.value === 'object' && result.value !== null) {
    if (!Array.isArray(result.value)) return result.value as JsonObject;
  }
  context.addIssue({
    code: 'custom',
    message: result.ok ? 'attributes must be an object' : result.issue,
  });
  return z.NEVER;
});

export const artifactMetadataSchema = z
  .strictObject({
    name: displayText(500),
    description: displayText(5000).nullable(),
    /** Synopsis or background as published by the source. */
    bio: displayText(5000).nullable(),
    releaseDate: z.iso.date().nullable(),
    attributes: attributesSchema.default({}),
  })
  .readonly();
export type ArtifactMetadata = z.output<typeof artifactMetadataSchema>;

const labelSchema = displayText(100);
const commonAttributes = {
  imdbId: z.string().regex(/^tt\d{7,10}$/),
  tmdbId: z.int().positive(),
  year: yearSchema,
  genres: z.array(labelSchema).max(50),
  /** BCP 47 tags such as `pt-BR`. Absent means unknown, not "none". */
  languages: z.array(labelSchema).max(50),
  edition: labelSchema,
  quality: labelSchema,
  artworkUrl: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value);
    return url.username === '' && url.password === '';
  }, 'must not carry credentials'),
};

/** Recommended attribute keys per category. None of them is required. */
export const ATTRIBUTE_SCHEMAS = {
  movie: commonAttributes,
  series: { ...commonAttributes, season: countSchema, episode: countSchema },
  game: { ...commonAttributes, platform: labelSchema },
} as const;

type Recommended<C extends Category> = (typeof ATTRIBUTE_SCHEMAS)[C];
export type RecommendedAttributes<C extends Category> = {
  readonly [K in keyof Recommended<C>]?: Recommended<C>[K] extends z.ZodType<infer T> ? T : never;
};

/** Reads the recommended keys that are present and well typed. Everything else is ignored. */
export function readAttributes<C extends Category>(
  category: C,
  attributes: JsonObject,
): RecommendedAttributes<C> {
  const schemas: Readonly<Record<string, z.ZodType>> = ATTRIBUTE_SCHEMAS[category];
  const found: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(schemas)) {
    if (!Object.hasOwn(attributes, key)) continue;
    const parsed = schema.safeParse(attributes[key]);
    if (parsed.success) found[key] = parsed.data;
  }
  return found as RecommendedAttributes<C>;
}
