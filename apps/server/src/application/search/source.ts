import type { ReleaseCandidate } from '@trickstarr/sdk';
import type { ExecutionErrorCode, ExecutionFailure } from '../execution/provider-executor.js';
import type { Truncation } from '../instrumentation.js';
import type { SourcePosition } from './cursor.js';
import type { PageLoader } from './pages.js';
import type { Participant } from './plan.js';
import type { ProviderReport } from './result.js';

/** Failures that may have passed by the time the next page is asked for. */
const PASSING: ReadonlySet<ExecutionErrorCode> = new Set([
  'RATE_LIMITED',
  'TIMEOUT',
  'UNAVAILABLE',
]);
/** So many in a row, and the provider is given up. This keeps every chain of cursors finite. */
const MAX_FAILURES = 2;

export interface SourceOptions {
  readonly participant: Participant;
  readonly start: SourcePosition;
  readonly loader: PageLoader;
  readonly maxPages: number;
  readonly maxDepth: number;
  /** Fingerprint of a cursor. */
  digest(cursor: string): string;
}

/** Where a new search starts. */
export function firstPosition(id: string): SourcePosition {
  return { id, cursor: null, offset: 0, position: 0, failures: 0, visited: [] };
}

interface CurrentPage {
  readonly items: readonly ReleaseCandidate[];
  readonly next: string | undefined;
  readonly stale: boolean;
  readonly refusals: number;
}

export interface Taken {
  readonly candidate: ReleaseCandidate;
  readonly stale: boolean;
  /** Count of the source's refusals from before it said this. */
  readonly refusals: number;
}

/** The releases of one provider within one search, read page by page. */
export class Source {
  readonly participant: Participant;
  readonly #options: SourceOptions;
  #at: SourcePosition;
  #page: CurrentPage | undefined;
  #pages = 0;
  /** `paused` gives nothing more to this search, but the next one can go on. */
  #state: 'open' | 'paused' | 'closed' = 'open';
  #failure: ExecutionFailure | undefined;
  #stale = false;
  #truncated: Truncation | undefined;
  /** Releases that made it into the response. */
  releases = 0;

  constructor(options: SourceOptions) {
    this.#options = options;
    this.participant = options.participant;
    this.#at = options.start;
    if (options.participant.refused !== undefined) {
      this.#failure = options.participant.refused;
      this.#state = 'closed';
    }
  }

  get open(): boolean {
    return this.#state === 'open';
  }

  /** Whether the search can be continued here. */
  get hasMore(): boolean {
    return this.#state !== 'closed';
  }

  /** Whether a page must be loaded before the next release can be taken. */
  get empty(): boolean {
    return this.#page === undefined;
  }

  get position(): SourcePosition {
    return this.#at;
  }

  /** Leaves the rest to the next search. */
  pause(): void {
    if (this.#state === 'open') this.#state = 'paused';
  }

  /** Gives up what is left. */
  truncate(reason: Truncation): void {
    this.#truncated = reason;
    this.#state = 'closed';
  }

  /** Loads the current page and returns its size. */
  async load(signal: AbortSignal): Promise<number> {
    const { participant, loader, maxPages } = this.#options;
    if (this.#pages >= maxPages) {
      this.pause();
      return 0;
    }
    this.#pages += 1;
    const loaded = await loader.load(participant, this.#at.cursor, signal);
    if (!loaded.ok) {
      this.#fail(loaded.error);
      return 0;
    }
    const { page, bytes } = loaded.value;
    if (loaded.stale !== undefined) {
      this.#stale = true;
      this.#failure = loaded.stale;
    }
    this.#at = { ...this.#at, failures: 0 };
    this.#page = {
      items: page.items,
      next: page.nextCursor,
      stale: loaded.stale !== undefined,
      refusals: loaded.refusals,
    };
    this.#turn();
    return bytes;
  }

  /** The next release of the current page. It stays the next one until `advance`. */
  peek(): Taken | undefined {
    const page = this.#page;
    const candidate = page?.items[this.#at.offset];
    if (page === undefined || candidate === undefined) return undefined;
    return { candidate, stale: page.stale, refusals: page.refusals };
  }

  /** Moves past the release that `peek` has shown. */
  advance(): void {
    this.#at = { ...this.#at, offset: this.#at.offset + 1, position: this.#at.position + 1 };
    this.#turn();
  }

  /** Moves on to the next page once the current one has been used up. */
  #turn(): void {
    if (this.#page === undefined || this.#at.offset < this.#page.items.length) return;
    const { next } = this.#page;
    this.#page = undefined;
    if (next === undefined) {
      this.#state = 'closed';
      return;
    }
    const { visited } = this.#at;
    const mark = this.#options.digest(next);
    if (visited.includes(mark)) {
      this.truncate('repeated-cursor');
    } else if (visited.length + 1 >= this.#options.maxDepth) {
      this.truncate('depth-limit');
    } else {
      this.#at = { ...this.#at, cursor: next, offset: 0, visited: [...visited, mark] };
    }
  }

  #fail(error: ExecutionFailure): void {
    this.#stale = false;
    this.#failure = error;
    const failures = this.#at.failures + 1;
    this.#at = { ...this.#at, failures };
    this.#state = PASSING.has(error.code) && failures < MAX_FAILURES ? 'paused' : 'closed';
  }

  report(): ProviderReport {
    const { id, version } = this.participant.manifest;
    const error = this.#failure;
    return Object.freeze({
      provider: Object.freeze({ id, version }),
      status: error === undefined ? 'ok' : this.#stale ? 'stale' : 'failed',
      ...(error === undefined ? {} : { error }),
      releases: this.releases,
      hasMore: this.hasMore,
      ...(this.#truncated === undefined ? {} : { truncated: this.#truncated }),
    });
  }
}
