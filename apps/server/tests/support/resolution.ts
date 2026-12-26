import { createFakeLogger } from '@trickstarr/provider-testing';
import {
  releaseCandidateSchema,
  type ArtifactInput,
  type JsonObject,
  type ReleaseCandidateInput,
  type ReleaseRef,
} from '@trickstarr/sdk';
import {
  DEFAULT_SEARCH,
  type ProviderIdentity,
  type ResolutionOutcome,
  type SearchSettings,
} from '@trickstarr/server';
import { createReleaseGuid } from '../../src/application/identity/release-guid.js';
import { createIdentityLedger } from '../../src/application/identity/verified-identities.js';
import { createCounters } from '../../src/application/instrumentation.js';
import { createProviderCalls } from '../../src/application/provider-calls.js';
import { createKnownReleases } from '../../src/application/resolution/known-releases.js';
import { createReferenceCodec } from '../../src/application/resolution/reference.js';
import { createResolutionService } from '../../src/application/resolution/resolution-service.js';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import {
  createFakeExecutor,
  fakeRelease,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';
import { clock, sealerWith } from './search.js';

export const HASH = 'a'.repeat(40);

/** A valid magnet artifact. */
export function fakeMagnet({
  attributes = {},
  ...overrides
}: Partial<Extract<ArtifactInput, { type: 'magnet' }>> & {
  readonly attributes?: JsonObject;
} = {}): ArtifactInput {
  return {
    type: 'magnet',
    uri: `magnet:?xt=urn:btih:${HASH}`,
    category: 'movie',
    metadata: { name: 'Reel', description: null, bio: null, releaseDate: null, attributes },
    infoHash: null,
    expiresAt: null,
    ...overrides,
  };
}

export function fakeTorrent(
  bytes: Uint8Array,
  overrides: Partial<Extract<ArtifactInput, { type: 'torrent' }>> = {},
): ArtifactInput {
  const { category, metadata, infoHash, expiresAt } = fakeMagnet();
  return { type: 'torrent', bytes, category, metadata, infoHash, expiresAt, ...overrides };
}

/** The resolution service around fake providers. Only the providers are fake. */
export function createResolutionHarness(
  providers: readonly FakeProvider[],
  limits: Partial<SearchSettings> = {},
) {
  const executor = createFakeExecutor(...providers);
  const instrumentation = createCounters();
  const logger = createFakeLogger();
  const calls = createProviderCalls({
    executor,
    clock,
    instrumentation,
    limits: { ...DEFAULT_SEARCH, ...limits },
  });
  const keyOf = ({ id, version }: ProviderIdentity, ref: ReleaseRef) =>
    JSON.stringify([id, version, ref]);
  const identities = createIdentityLedger({ clock, keyOf });
  const references = createReferenceCodec({ sealer: sealerWith(1), clock, ttlSeconds: 3600 });
  const guidOf = createReleaseGuid(sealerWith(9));
  const known = createKnownReleases({
    store: createMemoryStore({ clock, maxBytes: 1024 * 1024, maxEntries: 100 }),
    calls,
    keyOf,
    ttlSeconds: 3600,
  });
  const service = createResolutionService({
    calls,
    references,
    known,
    identities,
    guidOf,
    hasher: contentHasher,
    clock,
    logger,
    instrumentation,
  });
  /** Issues an ID as a search does. */
  const publish = (
    ref: string,
    release: Parameters<typeof fakeRelease>[1] = {},
    provider: ProviderIdentity = { id: 'sample', version: '1.0.0' },
  ) => {
    const input: ReleaseCandidateInput = fakeRelease(ref, release);
    const candidate = releaseCandidateSchema.parse(input);
    known.remember(provider, candidate, calls.refusals(provider));
    return references.issue(provider, candidate);
  };
  const resolve = (
    id: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<ResolutionOutcome> => service.resolve(id, { signal });
  return {
    calls,
    executor,
    guidOf,
    identities,
    known,
    logger,
    publish,
    references,
    resolve,
    counts: () => instrumentation.snapshot().counts,
  };
}
