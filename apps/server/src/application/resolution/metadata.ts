import {
  attributesSchema,
  provenanceOf,
  type ArtifactMetadata,
  type JsonObject,
  type JsonValue,
  type Provenance,
} from '@trickstarr/sdk';
import { isDeepStrictEqual } from 'node:util';
import type { KnownRelease } from './known-releases.js';
import type { MetadataConflict } from './result.js';

const FIELDS = ['name', 'description', 'bio', 'releaseDate'] as const;
const STRENGTH: Readonly<Record<Provenance, number>> = { unknown: 0, inferred: 1, source: 2 };

export interface MergedMetadata extends KnownRelease {
  readonly conflicts: readonly MetadataConflict[];
  readonly omitted: readonly string[];
}

/** Every value by field name. Absent and `null` attributes differ: `null` was said by somebody. */
function valuesOf({ attributes, ...canonical }: ArtifactMetadata): Map<string, JsonValue> {
  return new Map([
    ...FIELDS.map((name) => [name, canonical[name]] as const),
    ...Object.entries(attributes).map(([key, value]) => [`attributes.${key}`, value] as const),
  ]);
}

function merge(known: KnownRelease, resolved: KnownRelease): Omit<MergedMetadata, 'omitted'> {
  const before = valuesOf(known.metadata);
  const now = valuesOf(resolved.metadata);
  const values = new Map<string, JsonValue>();
  const provenance: Record<string, Provenance> = {};
  const conflicts: MetadataConflict[] = [];

  for (const field of new Set([...now.keys(), ...before.keys()])) {
    const theirs = before.get(field) ?? null;
    const ours = now.get(field) ?? null;
    const was = provenanceOf(known, field);
    const is = provenanceOf(resolved, field);
    // The better founded value stands. Between equals it is the more recent one.
    const older = ours === null || (theirs !== null && STRENGTH[was] > STRENGTH[is]);
    values.set(field, older ? theirs : ours);
    const origin = older ? was : is;
    if (origin !== 'unknown') provenance[field] = origin;
    if (ours === null || theirs === null || isDeepStrictEqual(ours, theirs)) continue;
    conflicts.push(
      Object.freeze({
        field,
        used: older ? 'search' : 'resolution',
        other: Object.freeze(
          older ? { value: ours, provenance: is } : { value: theirs, provenance: was },
        ),
      }),
    );
  }

  const attributes: Record<string, JsonValue> = {};
  for (const [field, value] of values) {
    if (field.startsWith('attributes.')) attributes[field.slice('attributes.'.length)] = value;
  }
  const canonical = Object.fromEntries(FIELDS.map((name) => [name, values.get(name) ?? null]));
  return {
    metadata: Object.freeze({
      ...(canonical as Omit<ArtifactMetadata, 'attributes'>),
      attributes: Object.freeze(attributes),
    }),
    provenance: Object.freeze(provenance),
    conflicts: Object.freeze(conflicts),
  };
}

/**
 * Adds what the search knew to what resolution returned. Fills gaps, invents nothing, and lists every
 * value that lost against another one. Depends only on its two arguments.
 */
export function mergeMetadata(
  known: KnownRelease | undefined,
  resolved: KnownRelease,
): MergedMetadata {
  const { metadata, provenance } = resolved;
  if (known === undefined) {
    return { metadata, provenance, conflicts: Object.freeze([]), omitted: Object.freeze([]) };
  }
  const merged = merge(known, resolved);
  if (attributesSchema.safeParse(merged.metadata.attributes).success) {
    return { ...merged, omitted: Object.freeze([]) };
  }
  // Both fit the limits by themselves, but not together. Part of a set could mislead, so none is added.
  const { attributes } = known.metadata;
  const none: JsonObject = Object.freeze({});
  const bare = { ...known, metadata: { ...known.metadata, attributes: none } };
  return {
    ...merge(bare, resolved),
    omitted: Object.freeze(
      Object.keys(attributes).filter(
        (key) => !isDeepStrictEqual(attributes[key], metadata.attributes[key]),
      ),
    ),
  };
}
