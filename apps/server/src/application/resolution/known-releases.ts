import {
  artifactMetadataSchema,
  type ArtifactMetadata,
  type Provenance,
  type ReleaseCandidate,
  type ReleaseRef,
} from '@trickstarr/sdk';
import type { CacheStore } from '../cache/cache-store.js';
import { looksSensitive } from '../cache/sensitive.js';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import type { ProviderCalls } from '../provider-calls.js';

/** What a search has said about a release. */
export interface KnownRelease {
  readonly metadata: ArtifactMetadata;
  readonly provenance: Readonly<Record<string, Provenance>>;
}

export interface KnownReleases {
  /** `refusals` is the count from before the source said this, see `ProviderCalls.refusals`. */
  remember(provider: ProviderIdentity, release: ReleaseCandidate, refusals: number): void;
  /** `undefined` if it is not or no longer known, or if the source has refused its content since. */
  recall(provider: ProviderIdentity, ref: ReleaseRef): Promise<KnownRelease | undefined>;
}

export interface KnownReleasesOptions {
  /** In this process only. */
  readonly store: CacheStore;
  readonly calls: Pick<ProviderCalls, 'refusals'>;
  /** Names a release by provider, version and reference without revealing the reference. */
  readonly keyOf: (provider: ProviderIdentity, ref: ReleaseRef) => string;
  readonly ttlSeconds: number;
}

interface Entry extends KnownRelease {
  readonly refusals: number;
}

/**
 * Remembers the metadata of releases that searches returned, so that resolving one does not lose what
 * was known about it. It only ever adds to a fresh answer of the source, and never replaces one.
 */
export function createKnownReleases(options: KnownReleasesOptions): KnownReleases {
  const { store, calls, keyOf, ttlSeconds } = options;
  return Object.freeze<KnownReleases>({
    remember: (provider, { ref, metadata, provenance }, refusals) => {
      if (looksSensitive({ ...metadata })) return;
      const entry: Entry = { refusals, metadata, provenance };
      void store.set(keyOf(provider, ref), JSON.stringify(entry), ttlSeconds * 1000);
    },
    recall: async (provider, ref) => {
      const text = await store.get(keyOf(provider, ref));
      if (text === undefined) return undefined;
      const { refusals, metadata, provenance } = JSON.parse(text) as Entry;
      if (refusals !== calls.refusals(provider)) return undefined;
      return { metadata: artifactMetadataSchema.parse(metadata), provenance };
    },
  });
}
