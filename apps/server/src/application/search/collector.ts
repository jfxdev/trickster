import type { Release, ReleaseCandidate } from '@trickstarr/sdk';
import { includesHash } from '../artifacts/info-hashes.js';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import type { ReleaseGuid } from '../identity/release-guid.js';
import type { VerifiedIdentities, VerifiedIdentity } from '../identity/verified-identities.js';
import { jsonSize } from './normalize.js';
import type { ReleaseIdentity, SearchResult, SourceRelease } from './result.js';
import type { Taken } from './source.js';

interface Collected {
  readonly first: SourceRelease;
  readonly alternatives: SourceRelease[];
}

/** Left out as `duplicate`, or not taken because the response is `full`. */
type Outcome = 'added' | 'duplicate' | 'full';

/** What JSON puts around an item and around an alternative, commas included. */
const ITEM_BYTES = ',"alternatives":[],'.length;
const ALTERNATIVE_BYTES = ','.length;

/**
 * Issues the public ID of a release. `refusals` is the count from before the source described it, see
 * `ProviderCalls.refusals`.
 */
export type PublishRelease = (
  provider: ProviderIdentity,
  candidate: ReleaseCandidate,
  refusals: number,
) => string;

export interface CollectorOptions {
  /** Limit for the items as JSON. The first one is always taken, so that every page moves on. */
  readonly maxBytes: number;
  /** What {@link Collector.seen} was at the end of the page before. */
  readonly seen: readonly string[];
  readonly identities: VerifiedIdentities;
  readonly digest: (text: string) => string;
  readonly guidOf: ReleaseGuid;
  readonly releaseId: PublishRelease;
}

/** A verified identity that contradicts what the source says by now is out of date. */
function identityOf(
  { infoHash }: ReleaseCandidate,
  verified: VerifiedIdentity | undefined,
): ReleaseIdentity {
  if (
    verified !== undefined &&
    (infoHash === null || includesHash(verified.infoHashes, infoHash))
  ) {
    return Object.freeze({ status: 'verified', ...verified });
  }
  return Object.freeze(
    infoHash === null ? { status: 'unknown' } : { status: 'declared', infoHash },
  );
}

/**
 * Gathers the items of one response and keeps out what has been returned before.
 *
 * A release is known by its provider, version and reference. Two of them are one item only if their
 * identities are verified and equal. What sources declare never merges or drops anything.
 */
export class Collector {
  readonly #options: CollectorOptions;
  readonly #before: ReadonlySet<string>;
  /** Fingerprints of what this page returns, alternatives included. */
  readonly #added = new Set<string>();
  readonly #items: Collected[] = [];
  readonly #verified = new Map<string, Collected>();
  #bytes = '[]'.length;
  #duplicates = 0;

  constructor(options: CollectorOptions) {
    this.#options = options;
    this.#before = new Set(options.seen);
  }

  /** Items on this page. */
  get size(): number {
    return this.#items.length;
  }

  get duplicates(): number {
    return this.#duplicates;
  }

  /** Fingerprints of every release and every verified identity returned, on this page and before. */
  get seen(): readonly string[] {
    return [...this.#before, ...this.#added];
  }

  add({ id, version }: ProviderIdentity, { candidate, stale, refusals }: Taken): Outcome {
    const { ref, ...described } = candidate;
    const { digest, identities, guidOf, releaseId, maxBytes } = this.#options;
    const provider = Object.freeze({ id, version });
    const identity = identityOf(candidate, identities.find(provider, ref));
    const own = digest(JSON.stringify(['release', id, version, ref]));
    const content =
      identity.status === 'verified'
        ? digest(JSON.stringify(['content', identity.infoHashes.v1, identity.infoHashes.v2]))
        : undefined;
    if (
      this.#added.has(own) ||
      this.#before.has(own) ||
      (content !== undefined && this.#before.has(content))
    ) {
      this.#duplicates += 1;
      return 'duplicate';
    }
    const release: Release = Object.freeze({
      id: releaseId(provider, candidate, refusals),
      providerId: id,
      ...described,
    });
    const guid = guidOf(provider, ref);
    const found: SourceRelease = Object.freeze({ guid, release, provider, ref, identity, stale });
    const same = content === undefined ? undefined : this.#verified.get(content);
    const bytes = jsonSize(found) + (same === undefined ? ITEM_BYTES : ALTERNATIVE_BYTES);
    if (this.size > 0 && this.#bytes + bytes > maxBytes) return 'full';
    this.#bytes += bytes;
    this.#added.add(own);
    if (same !== undefined) {
      same.alternatives.push(found);
      return 'added';
    }
    const item: Collected = { first: found, alternatives: [] };
    this.#items.push(item);
    if (content !== undefined) {
      this.#added.add(content);
      this.#verified.set(content, item);
    }
    return 'added';
  }

  results(): readonly SearchResult[] {
    return Object.freeze(
      this.#items.map(({ first, alternatives }) =>
        Object.freeze({ ...first, alternatives: Object.freeze([...alternatives]) }),
      ),
    );
  }
}
