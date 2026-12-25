import {
  artifactMetadataSchema,
  type ArtifactMetadata,
  type Clock,
  type Provenance,
  type ReleaseCandidate,
  type ReleaseRef,
} from '@trickster/sdk';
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
  remember(provider: ProviderIdentity, release: ReleaseCandidate): void;
  /** `undefined` if it is not or no longer known, or if the source has refused its content since. */
  recall(provider: ProviderIdentity, ref: ReleaseRef): Promise<KnownRelease | undefined>;
}

export interface KnownReleasesOptions {
  /** In this process only. */
  readonly store: CacheStore;
  readonly clock: Clock;
  readonly calls: Pick<ProviderCalls, 'refusedAt'>;
  /** Names a release by provider, version and reference without revealing the reference. */
  readonly keyOf: (provider: ProviderIdentity, ref: ReleaseRef) => string;
  readonly ttlSeconds: number;
}

interface Entry extends KnownRelease {
  readonly storedAt: number;
}

/**
 * Remembers the metadata of releases that searches returned, so that resolving one does not lose what
 * was known about it. It only ever adds to a fresh answer of the source, and never replaces one.
 */
export function createKnownReleases(options: KnownReleasesOptions): KnownReleases {
  const { store, clock, calls, keyOf, ttlSeconds } = options;
  return Object.freeze<KnownReleases>({
    remember: (provider, { ref, metadata, provenance }) => {
      if (looksSensitive({ ...metadata })) return;
      const entry: Entry = { storedAt: clock.now(), metadata, provenance };
      void store.set(keyOf(provider, ref), JSON.stringify(entry), ttlSeconds * 1000);
    },
    recall: async (provider, ref) => {
      const text = await store.get(keyOf(provider, ref));
      if (text === undefined) return undefined;
      const { storedAt, metadata, provenance } = JSON.parse(text) as Entry;
      if (storedAt <= (calls.refusedAt(provider) ?? -1)) return undefined;
      return { metadata: artifactMetadataSchema.parse(metadata), provenance };
    },
  });
}
