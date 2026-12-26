import type { Release, ReleaseRef } from '@trickstarr/sdk';
import type { ExecutionFailure, ProviderIdentity } from '../execution/provider-executor.js';
import type { VerifiedIdentity } from '../identity/verified-identities.js';
import type { Truncation } from '../instrumentation.js';
import type { Relevance } from '../ranking/ranker.js';

/**
 * How far it is known what a release is.
 *
 * - `verified`: this application has examined the torrent metadata that the release leads to, but no
 *   payload.
 * - `declared`: the source states an info hash, which nobody has checked. `release.provenance` tells
 *   whether the provider read or guessed it. It proves nothing, least of all that two releases are equal.
 * - `unknown`: there is no info hash.
 */
export type ReleaseIdentity =
  | ({ readonly status: 'verified' } & VerifiedIdentity)
  | { readonly status: 'declared'; readonly infoHash: string }
  | { readonly status: 'unknown' };

/** A release as one provider described it. */
export interface SourceRelease {
  /**
   * Recognizes this release in other responses, unlike `release.id`, which differs in each. It cannot be
   * resolved and does not identify content. Every alternative has its own. See ADR 017.
   */
  readonly guid: string;
  /** Its `id` is what can be resolved, for a limited time. */
  readonly release: Release;
  readonly provider: ProviderIdentity;
  /**
   * The provider's own reference, for resolution. It may be sensitive: do not log it, and do not
   * give it to clients.
   */
  readonly ref: ReleaseRef;
  readonly identity: ReleaseIdentity;
  /** Taken from an expired cache entry because the source failed. */
  readonly stale: boolean;
}

export interface SearchResult extends SourceRelease {
  /**
   * The same content under other references, each as its source describes it. Only a verified
   * identity makes one. Nothing is mixed into `release`, and conflicting values stay side by side.
   */
  readonly alternatives: readonly SourceRelease[];
}

export interface RankedResult extends SearchResult {
  /** Judges `release` alone. Its alternatives neither add to it nor take from it. */
  readonly relevance: Relevance;
}

export interface ProviderReport {
  readonly provider: ProviderIdentity;
  /** `ok` also means that nothing was found. `stale` answers come from an expired cache entry. */
  readonly status: 'ok' | 'stale' | 'failed';
  /** Set unless the status is `ok`. */
  readonly error?: ExecutionFailure;
  /** Releases of this provider in this response, alternatives included. */
  readonly releases: number;
  /** The provider has or may have more, which `nextCursor` leads to. */
  readonly hasMore: boolean;
  /** The provider had more, but it cannot be reached. */
  readonly truncated?: Truncation;
}

export interface SearchResponse {
  /** The most relevant of this page first. A later page may have more relevant ones. */
  readonly items: readonly RankedResult[];
  /** Absent at the end. A page may have few items or none and still have a next one. */
  readonly nextCursor?: string;
  /** In merge order. On a later page, only the providers that had more. */
  readonly providers: readonly ProviderReport[];
  /** At least one provider failed, answered from an expired entry or was cut short. */
  readonly partial: boolean;
  /** At least one item is stale. */
  readonly stale: boolean;
}
