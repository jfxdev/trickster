import { provenanceOf, type Release, type ReleaseCandidate, type ReleaseRef } from '@trickster/sdk';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import { jsonSize } from './normalize.js';
import type { SearchResult, SourceRelease } from './result.js';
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

export interface CollectorOptions {
  /** Limit for the items as JSON. The first one is always taken, so that every page moves on. */
  readonly maxBytes: number;
  /** Fingerprints of the releases returned on earlier pages. */
  readonly seen: readonly string[];
  digest(text: string): string;
  releaseId(provider: ProviderIdentity, ref: ReleaseRef): string;
}

/**
 * What makes two releases the same. Only an info hash that a source has stated identifies content.
 * Names, sizes and guesses never do.
 */
function identityOf({ id }: ProviderIdentity, candidate: ReleaseCandidate): string {
  const { infoHash, ref } = candidate;
  return infoHash !== null && provenanceOf(candidate, 'infoHash') === 'source'
    ? `hash:${infoHash}`
    : `ref:${id}:${ref}`;
}

/** Gathers the items of one response and keeps out what has been returned before. */
export class Collector {
  readonly #options: CollectorOptions;
  readonly #before: ReadonlySet<string>;
  readonly #items = new Map<string, Collected>();
  #bytes = '[]'.length;
  #duplicates = 0;

  constructor(options: CollectorOptions) {
    this.#options = options;
    this.#before = new Set(options.seen);
  }

  get size(): number {
    return this.#items.size;
  }

  get duplicates(): number {
    return this.#duplicates;
  }

  /** Every release returned so far, on this page and earlier ones. */
  get seen(): readonly string[] {
    return [...this.#before, ...this.#items.keys()];
  }

  add({ id, version }: ProviderIdentity, { candidate, stale }: Taken): Outcome {
    const identity = this.#options.digest(identityOf({ id, version }, candidate));
    if (this.#before.has(identity)) {
      this.#duplicates += 1;
      return 'duplicate';
    }
    const { ref, ...described } = candidate;
    const same = this.#items.get(identity);
    const known = same === undefined ? [] : [same.first, ...same.alternatives];
    if (known.some((other) => other.provider.id === id && other.ref === ref)) {
      this.#duplicates += 1;
      return 'duplicate';
    }
    const provider = Object.freeze({ id, version });
    const release: Release = Object.freeze({
      id: this.#options.releaseId(provider, ref),
      providerId: id,
      ...described,
    });
    const found: SourceRelease = Object.freeze({ release, provider, ref, stale });
    const bytes = jsonSize(found) + (same === undefined ? ITEM_BYTES : ALTERNATIVE_BYTES);
    if (this.size > 0 && this.#bytes + bytes > this.#options.maxBytes) return 'full';
    this.#bytes += bytes;
    if (same === undefined) this.#items.set(identity, { first: found, alternatives: [] });
    else same.alternatives.push(found);
    return 'added';
  }

  results(): readonly SearchResult[] {
    return Object.freeze(
      [...this.#items.values()].map(({ first, alternatives }) =>
        Object.freeze({ ...first, alternatives: Object.freeze([...alternatives]) }),
      ),
    );
  }
}
