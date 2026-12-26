import { isDeepStrictEqual } from 'node:util';
import {
  artifactMetadataSchema,
  provenanceOf,
  readAttributes,
  releaseCandidateSchema,
  type ArtifactMetadata,
  type Clock,
  type JsonValue,
  type Provenance,
  type Release,
} from '@trickstarr/sdk';
import {
  METADATA_LOOKUP_ERRORS,
  type MetadataLookupError,
  type MetadataProvider,
  type MetadataRecord,
} from './metadata-provider.js';

export type EnrichmentError =
  | MetadataLookupError
  | 'TIMEOUT'
  | 'CANCELLED'
  /** The record is not valid metadata, or too large together with what is known already. */
  | 'INVALID_OUTPUT'
  | 'INTERNAL';

/** A value the metadata provider has offered. */
export interface OfferedValue {
  /** `bio`, or `attributes.year`. */
  readonly field: string;
  readonly value: JsonValue;
  readonly provenance: Provenance;
}

/** The release itself is never changed; this stands next to it. */
export interface Enrichment {
  /** What the release says, with gaps filled. */
  readonly metadata: ArtifactMetadata;
  /** Where the values below come from. `null` without a metadata provider. */
  readonly provider: { readonly id: string; readonly version: string } | null;
  /** Values that were unknown before. Everything else in `metadata` is from the release. */
  readonly filled: readonly OfferedValue[];
  /** Values that differ from what the release says, which were not used. */
  readonly conflicts: readonly OfferedValue[];
  /** Why nothing was filled in. */
  readonly error?: EnrichmentError;
}

export interface EnrichmentCall {
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
  readonly clock: Clock;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

function readRecord({ category }: Release, record: MetadataRecord): MetadataRecord | undefined {
  const { metadata, provenance } = record;
  // The rules for metadata and provenance are those of a release, so this describes one.
  const parsed = releaseCandidateSchema.safeParse({
    ref: 'metadata',
    category,
    metadata,
    provenance,
    infoHash: null,
    sizeBytes: null,
    seeders: null,
  });
  return parsed.success ? parsed.data : undefined;
}

/** What the release says always stays, whatever its provenance. Only gaps are filled. */
function merge(
  known: ArtifactMetadata,
  record: MetadataRecord,
): Pick<Enrichment, 'metadata' | 'filled' | 'conflicts'> | undefined {
  const filled: OfferedValue[] = [];
  const conflicts: OfferedValue[] = [];
  /** Returns the value to use. */
  const settle = <T extends JsonValue>(field: string, current: T | undefined, offered: T): T => {
    if (offered === null || isDeepStrictEqual(current, offered)) return current ?? offered;
    const unknown = current === null || current === undefined;
    (unknown ? filled : conflicts).push(
      Object.freeze({ field, value: offered, provenance: provenanceOf(record, field) }),
    );
    return unknown ? offered : current;
  };

  const { metadata: offered } = record;
  const attributes: Record<string, JsonValue> = { ...known.attributes };
  // Sorted, so that the order in which a service lists its values changes nothing.
  for (const key of Object.keys(offered.attributes).sort()) {
    const value = offered.attributes[key] ?? null;
    if (value === null) continue;
    // Own keys only: a source may call one `toString`.
    const current = Object.hasOwn(attributes, key) ? attributes[key] : undefined;
    attributes[key] = settle(`attributes.${key}`, current, value);
  }
  const merged = artifactMetadataSchema.safeParse({
    name: settle('name', known.name, offered.name),
    description: settle('description', known.description, offered.description),
    bio: settle('bio', known.bio, offered.bio),
    releaseDate: settle('releaseDate', known.releaseDate, offered.releaseDate),
    attributes,
  });
  if (!merged.success) return undefined;
  return {
    metadata: merged.data,
    filled: Object.freeze(filled),
    conflicts: Object.freeze(conflicts),
  };
}

/**
 * Asks a metadata provider about a release. Never rejects: whatever goes wrong, the metadata of the
 * release is still there. Ends at the deadline or when the signal aborts, even if the provider
 * ignores both.
 */
export async function enrich(
  provider: MetadataProvider | undefined,
  release: Release,
  { signal, deadline, clock }: EnrichmentCall,
): Promise<Enrichment> {
  const { category, metadata } = release;
  const unchanged = { metadata, provider: null, filled: [], conflicts: [] };
  if (provider === undefined) return Object.freeze(unchanged);
  const identity = Object.freeze({ id: provider.id, version: provider.version });
  const failed = (error: EnrichmentError): Enrichment =>
    Object.freeze({ ...unchanged, provider: identity, error });

  const cancelled = () => signal.aborted;
  const remaining = deadline - clock.now();
  if (cancelled()) return failed('CANCELLED');
  if (remaining <= 0) return failed('TIMEOUT');

  const own = new AbortController();
  const combined = AbortSignal.any([signal, own.signal]);
  const interrupted = new Promise<'interrupted'>((resolve) => {
    const onAbort = () => {
      resolve('interrupted');
    };
    combined.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(
    () => {
      own.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    },
    Math.min(remaining, MAX_TIMER_MS),
  );
  const subject = Object.freeze({
    category,
    name: metadata.name,
    releaseDate: metadata.releaseDate,
    attributes: Object.freeze(readAttributes(category, metadata.attributes)),
  });
  try {
    const work = Promise.resolve(provider.lookup(subject, { signal: combined, deadline }));
    const lookup = await Promise.race([work, interrupted]);
    // Also when the provider was quicker to notice than the race.
    if (cancelled()) return failed('CANCELLED');
    if (lookup === 'interrupted' || clock.now() >= deadline) return failed('TIMEOUT');
    if (!lookup.ok) {
      return failed(METADATA_LOOKUP_ERRORS.includes(lookup.error) ? lookup.error : 'INTERNAL');
    }
    if (lookup.value === null) return Object.freeze({ ...unchanged, provider: identity });
    const record = readRecord(release, lookup.value);
    const merged = record && merge(metadata, record);
    return merged === undefined
      ? failed('INVALID_OUTPUT')
      : Object.freeze({ ...merged, provider: identity });
  } catch {
    if (cancelled()) return failed('CANCELLED');
    return failed(own.signal.aborted ? 'TIMEOUT' : 'INTERNAL');
  } finally {
    clearTimeout(timer);
    // Ends what the provider may have left running.
    own.abort();
  }
}
