import type { ProviderStatus } from '../application/execution/provider-executor.js';
import type { SourceStatus } from '../application/network/governor.js';
import type { KeyedDigest } from '../application/ports.js';
import type { ArtifactResolutionService } from '../application/resolution/resolution-service.js';
import type { SearchService } from '../application/search/search-service.js';

/** What the endpoints may use. They add no logic of their own to search, ranking or resolution. */
export interface ApiServices {
  readonly search: Pick<SearchService, 'search'>;
  readonly resolution: ArtifactResolutionService;
  readonly providers: () => readonly ProviderStatus[];
  /** Operational state of the sources. Asking for it calls no provider. */
  readonly sources: () => readonly SourceStatus[];
  /** Signs links that resolve one release without the API key. */
  readonly links: KeyedDigest;
}

export interface ApiLimits {
  /** For a whole request that needs several searches. */
  readonly deadlineMs: number;
  /** Releases that can be reached from one query. */
  readonly maxResults: number;
}
