import type { Clock, ReleaseRef } from '@trickstarr/sdk';
import { infoHashesOf, mainHash, type InfoHashes } from '../artifacts/info-hashes.js';
import type { ProviderIdentity } from '../execution/provider-executor.js';

/** Bounds what is remembered. The least recently used identity makes room, and only costs a merge. */
const MAX_IDENTITIES = 10_000;
/** A source may put something else behind a reference, so what was verified does not hold forever. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * What this application has found an artifact to be. Never what a provider has said about a release,
 * however sure it was.
 */
export interface VerifiedIdentity {
  /** The version 1 hash if there is one, else the version 2 hash. For where one has to do. */
  readonly infoHash: string;
  /**
   * Every hash of the artifact. All were computed from the same bytes, so two identities are equal
   * only if both hashes are. A hybrid is the same one whichever of them its source goes by.
   */
  readonly infoHashes: InfoHashes;
  /**
   * How it was verified. `torrent`: computed from the original `info` dictionary. A magnet link is no
   * basis, because the hash in it is one more statement of the provider.
   */
  readonly basis: 'torrent';
  /** Epoch milliseconds. */
  readonly verifiedAt: number;
}

/** Read by search. */
export interface VerifiedIdentities {
  /** What the release behind this reference was resolved to. */
  find(provider: ProviderIdentity, ref: ReleaseRef): VerifiedIdentity | undefined;
}

/** Written by resolution (#5), and by nothing else. */
export interface IdentityLedger extends VerifiedIdentities {
  /**
   * Call this only with hashes that the application has computed from torrent metadata it has validated,
   * and that do not contradict what the provider declared. Throws if they are no info hashes.
   */
  record(provider: ProviderIdentity, ref: ReleaseRef, infoHashes: InfoHashes): VerifiedIdentity;
  /** Call this when a reference is gone or its artifact did not pass validation. */
  forget(provider: ProviderIdentity, ref: ReleaseRef): void;
}

export interface IdentityLedgerOptions {
  readonly clock: Clock;
  /** Names a release in little space, differently for every provider, version and reference. */
  readonly keyOf: (provider: ProviderIdentity, ref: ReleaseRef) => string;
  readonly maxEntries?: number;
}

function checked({ v1, v2 }: InfoHashes): InfoHashes {
  const valid =
    (v1 === null || /^[0-9a-f]{40}$/.test(v1)) && (v2 === null || /^[0-9a-f]{64}$/.test(v2));
  const hashes = valid ? infoHashesOf(v1, v2) : undefined;
  if (hashes === undefined) throw new TypeError('Not an info hash');
  return hashes;
}

/** Lives in memory. After a restart releases stay apart until they are resolved again. */
export function createIdentityLedger(options: IdentityLedgerOptions): IdentityLedger {
  const { clock, keyOf, maxEntries = MAX_IDENTITIES } = options;
  // Insertion order is the order of use.
  const entries = new Map<string, VerifiedIdentity>();

  return Object.freeze<IdentityLedger>({
    find: (provider, ref) => {
      const key = keyOf(provider, ref);
      const identity = entries.get(key);
      if (identity === undefined) return undefined;
      entries.delete(key);
      if (clock.now() - identity.verifiedAt >= MAX_AGE_MS) return undefined;
      entries.set(key, identity);
      return identity;
    },
    record: (provider, ref, computed) => {
      const infoHashes = checked(computed);
      const identity: VerifiedIdentity = Object.freeze({
        infoHash: mainHash(infoHashes),
        infoHashes,
        basis: 'torrent',
        verifiedAt: clock.now(),
      });
      const key = keyOf(provider, ref);
      entries.delete(key);
      for (const oldest of entries.keys()) {
        if (entries.size < maxEntries) break;
        entries.delete(oldest);
      }
      entries.set(key, identity);
      return identity;
    },
    forget: (provider, ref) => {
      entries.delete(keyOf(provider, ref));
    },
  });
}
