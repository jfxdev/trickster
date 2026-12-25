import type { Release, ReleaseRef } from '@trickster/sdk';
import type { ExecutionFailure, ProviderIdentity } from '../execution/provider-executor.js';
import type { Truncation } from '../instrumentation.js';
import type { Relevance } from '../ranking/ranker.js';

/** A release as one provider described it. */
export interface SourceRelease {
  readonly release: Release;
  readonly provider: ProviderIdentity;
  /**
   * The provider's own reference, for resolution. It may be sensitive: do not log it, and do not
   * give it to clients.
   */
  readonly ref: ReleaseRef;
  /** Taken from an expired cache entry because the source failed. */
  readonly stale: boolean;
}

export interface SearchResult extends SourceRelease {
  /**
   * The same content, by verified info hash, as other sources describe it. Nothing is mixed into
   * `release`, so every value keeps its provenance.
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
