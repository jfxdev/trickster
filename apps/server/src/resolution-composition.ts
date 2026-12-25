import type { Clock, Logger, ReleaseCandidate, ReleaseRef } from '@trickster/sdk';
import { KNOWN_RELEASES_SHARE } from './application/cache/settings.js';
import type { ProviderIdentity } from './application/execution/provider-executor.js';
import type { IdentityLedger } from './application/identity/verified-identities.js';
import type { Instrumentation } from './application/instrumentation.js';
import type { ProviderCalls } from './application/provider-calls.js';
import { createKnownReleases } from './application/resolution/known-releases.js';
import { createReferenceCodec } from './application/resolution/reference.js';
import {
  createResolutionService,
  type ArtifactResolutionService,
} from './application/resolution/resolution-service.js';
import { createMemoryStore } from './infrastructure/cache/memory-store.js';
import type { Settings } from './infrastructure/config.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import type { Secrets } from './infrastructure/secrets.js';
import { createTokenSealer } from './infrastructure/token-sealer.js';

export interface ResolutionRuntimeOptions {
  readonly calls: ProviderCalls;
  readonly identities: IdentityLedger;
  /** Names a release by provider, version and reference without revealing the reference. */
  readonly keyOf: (provider: ProviderIdentity, ref: ReleaseRef) => string;
  readonly instrumentation: Instrumentation;
  readonly settings: Settings;
  readonly secrets: Secrets;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface ResolutionRuntime {
  readonly resolution: ArtifactResolutionService;
  /** Issues the public ID of a release that a search returns, and remembers its metadata. */
  readonly publish: (provider: ProviderIdentity, release: ReleaseCandidate) => string;
}

/** Wires resolution, the references it accepts and what it knows about them. */
export function createResolutionRuntime(options: ResolutionRuntimeOptions): ResolutionRuntime {
  const { calls, identities, keyOf, instrumentation, settings, secrets, clock, logger } = options;
  const ttlSeconds = settings.resolution.referenceTtlSeconds;
  // Keys of their own, derived from the API key: references survive a restart, end when the key is
  // rotated, and are nothing but noise to the code that reads cursors.
  const references = createReferenceCodec({
    sealer: createTokenSealer({
      encryption: secrets.apiKey.deriveKey('release-reference'),
      digest: secrets.apiKey.deriveKey('release-reference-digest'),
    }),
    clock,
    ttlSeconds,
  });
  const known = createKnownReleases({
    store: createMemoryStore({
      clock,
      maxBytes: Math.floor(settings.cache.maxBytes * KNOWN_RELEASES_SHARE),
      maxEntries: settings.cache.maxEntries,
    }),
    clock,
    calls,
    keyOf,
    ttlSeconds,
  });
  return Object.freeze({
    resolution: createResolutionService({
      calls,
      references,
      known,
      identities,
      hasher: contentHasher,
      clock,
      logger,
      instrumentation,
    }),
    publish: (provider: ProviderIdentity, release: ReleaseCandidate) => {
      known.remember(provider, release);
      return references.issue(provider, release);
    },
  });
}
