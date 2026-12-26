import type {
  ArtifactMetadata,
  Category,
  Provenance,
  RecommendedAttributes,
} from '@trickstarr/sdk';

/** What a lookup may use. Not who offers the release, nor its reference or info hash. */
export interface MetadataSubject {
  readonly category: Category;
  readonly name: string;
  readonly releaseDate: string | null;
  /** Recommended attributes that are present and well typed. */
  readonly attributes: RecommendedAttributes<Category>;
}

/** Canonical metadata of a work. Everything unknown is `null` or absent. */
export interface MetadataRecord {
  readonly metadata: ArtifactMetadata;
  /** By field, as in a release: `source` if the service states it, `inferred` if it was derived. */
  readonly provenance: Readonly<Record<string, Provenance>>;
}

export const METADATA_LOOKUP_ERRORS = ['RATE_LIMITED', 'ACCESS_DENIED', 'UNAVAILABLE'] as const;
export type MetadataLookupError = (typeof METADATA_LOOKUP_ERRORS)[number];

export type MetadataLookup =
  /** `null` if the service does not know the work, or cannot tell which one is meant. */
  | { readonly ok: true; readonly value: MetadataRecord | null }
  | { readonly ok: false; readonly error: MetadataLookupError };

/**
 * A service that knows about works, not about releases. It has nothing to do with the providers of
 * releases and does not use their SDK contract. Optional: nothing in this service needs one, and
 * none is included. See ADR 014.
 */
export interface MetadataProvider {
  readonly id: string;
  readonly version: string;
  lookup(
    subject: MetadataSubject,
    call: { readonly signal: AbortSignal; readonly deadline: number },
  ): Promise<MetadataLookup>;
}
