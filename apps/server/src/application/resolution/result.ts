import type { Artifact, JsonValue, Provenance, RetryHint } from '@trickstarr/sdk';
import type { ArtifactProblemCode } from '../artifacts/problem.js';
import type { InfoHashes } from '../artifacts/info-hashes.js';
import type { ExecutionErrorCode, ProviderIdentity } from '../execution/provider-executor.js';
import type { ReleaseIdentity } from '../search/result.js';

export type ResolutionErrorCode =
  /**
   * `INVALID_REFERENCE` and `EXPIRED_REFERENCE` stand for the public ID and for the provider's own
   * reference alike. In both cases only a new search helps.
   */
  | ExecutionErrorCode
  | ArtifactProblemCode
  /** The artifact is not the one that the release, or the provider with it, has declared. */
  | 'IDENTITY_MISMATCH'
  /** The provider returned an artifact whose time is already over. */
  | 'EXPIRED_ARTIFACT';

export interface ResolutionFailure {
  readonly code: ResolutionErrorCode;
  /** Written by the application, and safe to show. */
  readonly message: string;
  readonly retry?: RetryHint;
}

/** Search and resolution disagree about a value. Neither is dropped without a trace. */
export interface MetadataConflict {
  /** `name`, `description`, `bio`, `releaseDate` or `attributes.<key>`. */
  readonly field: string;
  /** Whose value the artifact carries. */
  readonly used: 'search' | 'resolution';
  /** What the other one says. */
  readonly other: { readonly value: JsonValue; readonly provenance: Provenance };
}

export interface ResolvedArtifact {
  /** The same as that of the release in a search, so that a client can put the two together. */
  readonly guid: string;
  readonly provider: ProviderIdentity;
  /**
   * The canonical artifact. Its magnet link has been written anew and its torrent metadata checked.
   * `infoHash` is what the provider declared, which `infoHashes` contains. The link or the metadata
   * may carry credentials of the source: do not log or store it.
   */
  readonly artifact: Artifact;
  /** `verified` only if computed from torrent metadata. A magnet link just declares what it names. */
  readonly identity: ReleaseIdentity;
  /** Read from the magnet link, or computed from the torrent metadata. */
  readonly infoHashes: InfoHashes;
  /**
   * Whether the metadata of the artifact includes what the search had said about the release. With
   * `unavailable`, it is only what the provider returned with the artifact, and `null` may have been
   * known before: after a restart, for lack of memory, because the source has refused access since, or
   * because it seemed to hold a credential.
   */
  readonly searchMetadata: 'merged' | 'unavailable';
  readonly conflicts: readonly MetadataConflict[];
  /** Attributes known from the search for which there was no room. Usually empty. */
  readonly omitted: readonly string[];
}

export type ResolutionOutcome =
  | { readonly ok: true; readonly value: ResolvedArtifact }
  | {
      readonly ok: false;
      /** Absent if the public ID could not be read. */
      readonly provider?: ProviderIdentity;
      readonly error: ResolutionFailure;
    };
