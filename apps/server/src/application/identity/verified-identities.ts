import { infoHashSchema, type Clock, type ReleaseRef } from '@trickster/sdk';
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
  /** Lower case. */
  readonly infoHash: string;
  /**
   * How it was verified. `torrent`: computed from the original `info` dictionary. A magnet link is no
   * basis, because the hash in it is one more statement of the provider.
   */
  readonly basis: 'torrent';
}

/** Read by search. */
export interface VerifiedIdentities {
  /** What the release behind this reference was resolved to. */
  find(provider: ProviderIdentity, ref: ReleaseRef): VerifiedIdentity | undefined;
}

/** Written by resolution (#5), and by nothing else. */
export interface IdentityLedger extends VerifiedIdentities {
  /**
   * Call this only for an artifact that the application has parsed and validated itself, and that does not
   * contradict the info hash the provider declared. Throws if `infoHash` is not one.
   */
  record(provider: ProviderIdentity, ref: ReleaseRef, identity: VerifiedIdentity): void;
  /** Call this when a reference is gone or its artifact did not pass validation. */
  forget(provider: ProviderIdentity, ref: ReleaseRef): void;
}

export interface IdentityLedgerOptions {
  readonly clock: Clock;
  /** Names a release in little space, differently for every provider, version and reference. */
  readonly keyOf: (provider: ProviderIdentity, ref: ReleaseRef) => string;
  readonly maxEntries?: number;
}

/** Lives in memory. After a restart releases stay apart until they are resolved again. */
export function createIdentityLedger(options: IdentityLedgerOptions): IdentityLedger {
  const { clock, keyOf, maxEntries = MAX_IDENTITIES } = options;
  // Insertion order is the order of use.
  const entries = new Map<string, { identity: VerifiedIdentity; expiresAt: number }>();

  return Object.freeze<IdentityLedger>({
    find: (provider, ref) => {
      const key = keyOf(provider, ref);
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      if (entry.expiresAt <= clock.now()) return undefined;
      entries.set(key, entry);
      return entry.identity;
    },
    record: (provider, ref, { infoHash, basis }) => {
      const identity = Object.freeze({ infoHash: infoHashSchema.parse(infoHash), basis });
      const key = keyOf(provider, ref);
      entries.delete(key);
      for (const oldest of entries.keys()) {
        if (entries.size < maxEntries) break;
        entries.delete(oldest);
      }
      entries.set(key, { identity, expiresAt: clock.now() + MAX_AGE_MS });
    },
    forget: (provider, ref) => {
      entries.delete(keyOf(provider, ref));
    },
  });
}
