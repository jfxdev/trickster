import { z } from 'zod';
import { providerIdSchema } from './manifest.js';
import { artifactMetadataSchema, categorySchema, type ArtifactMetadata } from './metadata.js';
import { cursorSchema, releaseRefSchema } from './opaque.js';
import { MAX_PAGE_SIZE } from './query.js';

export const PROVENANCE = ['source', 'inferred', 'unknown'] as const;
export type Provenance = (typeof PROVENANCE)[number];

export const MAX_TORRENT_BYTES = 5 * 1024 * 1024;

const METADATA_FIELDS = ['name', 'description', 'bio', 'releaseDate'] as const;
const ATTRIBUTE_PREFIX = 'attributes.';

const provenanceSchema = z.record(z.string(), z.enum(PROVENANCE)).default({}).readonly();

interface Described {
  readonly metadata: ArtifactMetadata;
  readonly provenance: Readonly<Record<string, Provenance>>;
  readonly infoHash: string | null;
  readonly sizeBytes?: number | null;
  readonly seeders?: number | null;
}

function fieldValue(subject: Described, field: string): { value: unknown } | undefined {
  if (field.startsWith(ATTRIBUTE_PREFIX)) {
    const key = field.slice(ATTRIBUTE_PREFIX.length);
    const { attributes } = subject.metadata;
    return { value: Object.hasOwn(attributes, key) ? attributes[key] : null };
  }
  const metadataField = METADATA_FIELDS.find((name) => name === field);
  if (metadataField !== undefined) return { value: subject.metadata[metadataField] };
  if (field === 'infoHash') return { value: subject.infoHash };
  if (field === 'sizeBytes' && subject.sizeBytes !== undefined) {
    return { value: subject.sizeBytes };
  }
  if (field === 'seeders' && subject.seeders !== undefined) return { value: subject.seeders };
  return undefined;
}

/** An unknown value can never be reported as sourced or inferred. */
function checkProvenance(subject: Described, context: z.RefinementCtx): void {
  for (const [field, origin] of Object.entries(subject.provenance)) {
    const found = fieldValue(subject, field);
    if (found === undefined) {
      context.addIssue({ code: 'custom', path: ['provenance', field], message: 'unknown field' });
    } else if (found.value === null && origin !== 'unknown') {
      context.addIssue({
        code: 'custom',
        path: ['provenance', field],
        message: `a missing value cannot be "${origin}"`,
      });
    }
  }
}

export const infoHashSchema = z
  .string()
  .regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/)
  .transform((value) => value.toLowerCase());

const countSchema = z.int().min(0);

const releaseFields = {
  category: categorySchema,
  metadata: artifactMetadataSchema,
  infoHash: infoHashSchema.nullable(),
  sizeBytes: countSchema.nullable(),
  seeders: countSchema.nullable(),
  provenance: provenanceSchema,
};

/** A discovered release as returned by a provider. */
export const releaseCandidateSchema = z
  .strictObject({ ref: releaseRefSchema, ...releaseFields })
  .superRefine(checkProvenance)
  .readonly();
export type ReleaseCandidate = z.output<typeof releaseCandidateSchema>;
export type ReleaseCandidateInput = z.input<typeof releaseCandidateSchema>;

/** A release as published by the application, which assigns `id` and ownership. */
export const releaseSchema = z
  .strictObject({
    id: z.string().min(1).max(4096),
    providerId: providerIdSchema,
    ...releaseFields,
  })
  .superRefine(checkProvenance)
  .readonly();
export type Release = z.output<typeof releaseSchema>;

export const searchPageSchema = z
  .strictObject({
    items: z.array(releaseCandidateSchema).max(MAX_PAGE_SIZE).readonly(),
    /** Absent when the results are exhausted. */
    nextCursor: cursorSchema.optional(),
    /** Absent when the source does not report a total. */
    total: countSchema.optional(),
  })
  .readonly();
export type SearchPage = z.output<typeof searchPageSchema>;

function isMagnetUri(uri: string): boolean {
  if (!uri.startsWith('magnet:?') || /\s/.test(uri)) return false;
  return new URLSearchParams(uri.slice('magnet:?'.length))
    .getAll('xt')
    .some(
      (topic) =>
        /^urn:btih:(?:[0-9a-fA-F]{40}|[A-Za-z2-7]{32})$/.test(topic) ||
        /^urn:btmh:1220[0-9a-fA-F]{64}$/.test(topic),
    );
}

const artifactFields = {
  category: categorySchema,
  metadata: artifactMetadataSchema,
  infoHash: infoHashSchema.nullable(),
  /** Epoch milliseconds, or `null` when unknown. */
  expiresAt: countSchema.nullable(),
  provenance: provenanceSchema,
};

/**
 * A resolved artifact descriptor. These checks are structural; the application performs the full
 * magnet and torrent validation. Payload data is never part of an artifact.
 */
export const artifactSchema = z.discriminatedUnion('type', [
  z
    .strictObject({
      type: z.literal('magnet'),
      uri: z.string().max(8192).refine(isMagnetUri, 'must be a BitTorrent magnet URI'),
      ...artifactFields,
    })
    .superRefine(checkProvenance)
    .readonly(),
  z
    .strictObject({
      type: z.literal('torrent'),
      bytes: z.custom<Uint8Array>(
        (value) =>
          value instanceof Uint8Array &&
          value.byteLength > 0 &&
          value.byteLength <= MAX_TORRENT_BYTES,
        'must be bounded torrent metadata',
      ),
      ...artifactFields,
    })
    .superRefine(checkProvenance)
    .readonly(),
]);
export type Artifact = z.output<typeof artifactSchema>;
export type ArtifactInput = z.input<typeof artifactSchema>;

/** Provenance of a field, defaulting to `unknown`. */
export function provenanceOf(
  subject: { readonly provenance: Readonly<Record<string, Provenance>> },
  field: string,
): Provenance {
  return subject.provenance[field] ?? 'unknown';
}
