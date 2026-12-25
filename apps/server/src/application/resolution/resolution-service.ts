import type { Artifact, Clock, Logger } from '@trickster/sdk';
import { areIncluded, includesHash, mainHash, type InfoHashes } from '../artifacts/info-hashes.js';
import { readMagnet } from '../artifacts/magnet.js';
import { ArtifactProblem } from '../artifacts/problem.js';
import { inspectTorrent } from '../artifacts/torrent.js';
import type { CacheStore } from '../cache/cache-store.js';
import { createResponseCache } from '../cache/response-cache.js';
import { failure as executionFailure } from '../execution/failure.js';
import type { ReleaseGuid } from '../identity/release-guid.js';
import type { IdentityLedger } from '../identity/verified-identities.js';
import type { Instrumentation } from '../instrumentation.js';
import { isTimeout } from '../network/failure.js';
import type { ContentHasher } from '../ports.js';
import type { ProviderCalls } from '../provider-calls.js';
import { normalizeDescribed } from '../search/normalize.js';
import type { ReleaseIdentity } from '../search/result.js';
import type { KnownReleases } from './known-releases.js';
import { mergeMetadata } from './metadata.js';
import type { ReferenceCodec, ReleaseReference } from './reference.js';
import type {
  ResolutionErrorCode,
  ResolutionFailure,
  ResolutionOutcome,
  ResolvedArtifact,
} from './result.js';

export interface ResolutionServiceOptions {
  readonly calls: Pick<ProviderCalls, 'resolve' | 'refusals'>;
  readonly references: Pick<ReferenceCodec, 'open'>;
  readonly known: Pick<KnownReleases, 'recall'>;
  readonly identities: IdentityLedger;
  readonly guidOf: ReleaseGuid;
  readonly hasher: ContentHasher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly instrumentation: Instrumentation;
}

export interface ArtifactResolutionService {
  /**
   * Resolves the ID of a release that a search has returned, through the provider that issued it and no
   * other. **Never rejects.** Identical requests share one call. Nothing is cached, and once `signal`
   * aborts nothing but `CANCELLED` or `TIMEOUT` is returned.
   */
  resolve(releaseId: string, options: { readonly signal: AbortSignal }): Promise<ResolutionOutcome>;
}

const OWN_MESSAGES = {
  INVALID_ARTIFACT: 'The provider returned an artifact that is not valid',
  UNSUPPORTED_ARTIFACT: 'The provider returned an artifact of an unsupported kind',
  IDENTITY_MISMATCH: 'The artifact is not the one that was declared',
  EXPIRED_ARTIFACT: 'The provider returned an artifact that has expired',
} as const;
type OwnCode = keyof typeof OWN_MESSAGES;

/** After these, what was once verified about a reference no longer holds. */
const DISPROVED: ReadonlySet<ResolutionErrorCode> = new Set([
  'NOT_FOUND',
  'INVALID_REFERENCE',
  'EXPIRED_REFERENCE',
  'INVALID_OUTPUT',
  'INVALID_ARTIFACT',
  'UNSUPPORTED_ARTIFACT',
  'IDENTITY_MISMATCH',
]);

/** Says why, for the log. Names a rule, never a value. */
class Refused extends Error {
  constructor(
    readonly failure: ResolutionFailure,
    reason = '',
  ) {
    super(reason);
  }
}

function refuse(code: OwnCode, reason: string): never {
  throw new Refused(Object.freeze({ code, message: OWN_MESSAGES[code] }), reason);
}

/** What one call returned, checked as far as that does not depend on who asked. */
type Inspected =
  { readonly artifact: Artifact; readonly infoHashes: InfoHashes } | { readonly refused: Refused };

/** Artifacts may carry credentials of a source, so there is no place to keep them. */
const NOWHERE: CacheStore = {
  get: () => Promise.resolve(undefined),
  set: () => Promise.resolve(),
  delete: () => Promise.resolve(),
};

export function createResolutionService(
  options: ResolutionServiceOptions,
): ArtifactResolutionService {
  const { calls, references, known, identities, guidOf } = options;
  const { hasher, clock, logger, instrumentation } = options;
  // Only for sharing one call among everybody who waits for the same thing.
  const flights = createResponseCache<Inspected>({
    store: NOWHERE,
    clock,
    random: () => 0,
    encode: () => undefined,
    decode: () => undefined,
  });

  function inspect(found: Artifact): Inspected {
    try {
      let artifact = normalizeDescribed(found);
      let infoHashes: InfoHashes;
      if (artifact.type === 'magnet') {
        const magnet = readMagnet(artifact.uri);
        artifact = Object.freeze({ ...artifact, uri: magnet.uri });
        ({ infoHashes } = magnet);
      } else {
        infoHashes = inspectTorrent(artifact.bytes, hasher);
      }
      if (artifact.infoHash !== null && !includesHash(infoHashes, artifact.infoHash)) {
        refuse('IDENTITY_MISMATCH', 'the provider declares another info hash with the artifact');
      }
      return { artifact, infoHashes };
    } catch (error) {
      if (error instanceof Refused) return { refused: error };
      if (!(error instanceof ArtifactProblem)) throw error;
      const { code, message } = error;
      return { refused: new Refused({ code, message: OWN_MESSAGES[code] }, message) };
    }
  }

  /** Throws `Refused` once the caller must not get an answer any more. */
  function assertWanted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new Refused(executionFailure(isTimeout(signal) ? 'TIMEOUT' : 'CANCELLED'));
    }
  }

  /** Tells the ledger what the reference leads to now. */
  function identify(
    { provider, ref, infoHash: expected }: ReleaseReference,
    { type, infoHash: declared }: Artifact,
    infoHashes: InfoHashes,
  ): Exclude<ReleaseIdentity, { status: 'unknown' }> {
    if (type === 'torrent') {
      return Object.freeze({
        status: 'verified',
        ...identities.record(provider, ref, infoHashes),
      });
    }
    const verified = identities.find(provider, ref);
    // The reference leads somewhere else by now, though this proves nothing about where.
    if (verified !== undefined && !areIncluded(infoHashes, verified.infoHashes)) {
      identities.forget(provider, ref);
    }
    return Object.freeze({
      status: 'declared',
      infoHash: expected ?? declared ?? mainHash(infoHashes),
    });
  }

  async function run(
    reference: ReleaseReference,
    signal: AbortSignal,
    onCoalesced: () => void,
  ): Promise<ResolvedArtifact> {
    const { provider, ref } = reference;
    const loaded = await flights.load({
      // With the count, so that nobody joins a call from before a refusal.
      key: JSON.stringify([provider.id, provider.version, calls.refusals(provider), ref]),
      signal,
      lifetime: () => ({ freshMs: 0, staleMs: 0 }),
      fetch: async (shared) => {
        const outcome = await calls.resolve(provider, ref, shared);
        return outcome.ok ? { ok: true, value: inspect(outcome.value) } : outcome;
      },
    });
    if (loaded.coalesced) onCoalesced();
    assertWanted(signal);
    if (!loaded.ok) throw new Refused(loaded.error);
    if ('refused' in loaded.value) throw loaded.value.refused;

    const { artifact, infoHashes } = loaded.value;
    if (artifact.category !== reference.category) {
      refuse('INVALID_ARTIFACT', 'its category is not that of the release');
    }
    if (reference.infoHash !== null && !includesHash(infoHashes, reference.infoHash)) {
      refuse('IDENTITY_MISMATCH', 'the release declared another info hash');
    }
    const before = await known.recall(provider, ref);
    assertWanted(signal);
    if (artifact.expiresAt !== null && artifact.expiresAt <= clock.now()) {
      refuse('EXPIRED_ARTIFACT', 'its time is over');
    }

    const { metadata, provenance, conflicts, omitted } = mergeMetadata(before, artifact);
    // The declaration of the search is kept if the provider did not repeat it.
    const infoHash = artifact.infoHash ?? reference.infoHash;
    const origin =
      artifact.infoHash === null ? reference.infoHashOrigin : artifact.provenance['infoHash'];
    const described = {
      metadata,
      infoHash,
      provenance: Object.freeze({
        ...provenance,
        ...(origin === undefined ? {} : { infoHash: origin }),
      }),
    };
    const identity = identify(reference, artifact, infoHashes);
    return Object.freeze({
      guid: guidOf(provider, ref),
      provider,
      artifact: Object.freeze(
        artifact.type === 'torrent'
          ? // Everybody who waited gets a copy, because bytes cannot be frozen.
            { ...artifact, ...described, bytes: new Uint8Array(artifact.bytes) }
          : { ...artifact, ...described },
      ),
      identity,
      infoHashes,
      searchMetadata: before === undefined ? 'unavailable' : 'merged',
      conflicts,
      omitted,
    });
  }

  async function attempt(
    releaseId: string,
    signal: AbortSignal,
    onCoalesced: () => void,
  ): Promise<ResolutionOutcome> {
    const reference = references.open(releaseId);
    if (typeof reference === 'string') return { ok: false, error: executionFailure(reference) };
    const { provider, ref } = reference;
    try {
      assertWanted(signal);
      return { ok: true, value: await run(reference, signal, onCoalesced) };
    } catch (error) {
      const refused =
        error instanceof Refused
          ? error
          : new Refused(executionFailure('INTERNAL'), 'unexpected failure');
      const { failure, message: reason } = refused;
      if (DISPROVED.has(failure.code)) identities.forget(provider, ref);
      // Other failures are in the log of the provider already.
      if (reason !== '') {
        const { id: providerId, version } = provider;
        logger.warn('artifact refused', { providerId, version, code: failure.code, reason });
      }
      return { ok: false, provider, error: failure };
    }
  }

  return Object.freeze<ArtifactResolutionService>({
    resolve: async (releaseId, { signal }) => {
      const startedAt = clock.now();
      let coalesced = false;
      const outcome = await attempt(releaseId, signal, () => {
        coalesced = true;
      });
      instrumentation.record({
        type: 'resolution',
        outcome: outcome.ok ? outcome.value.identity.status : outcome.error.code,
        coalesced,
        durationMs: clock.now() - startedAt,
      });
      return Object.freeze(outcome);
    },
  });
}
