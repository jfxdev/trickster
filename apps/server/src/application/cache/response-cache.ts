import type { Clock, JsonObject } from '@trickstarr/sdk';
import { failure } from '../execution/failure.js';
import type { ExecutionErrorCode, ExecutionFailure } from '../execution/provider-executor.js';
import { REFUSALS } from '../execution/refusals.js';
import { isTimeout } from '../network/failure.js';
import type { CacheStore } from './cache-store.js';

/** Expiries are brought forward by up to this share, so that they do not all fall together. */
const JITTER = 0.1;

/** Failures an older answer may stand in for. A broken provider, for one, must be seen. */
const STALE_IF: ReadonlySet<ExecutionErrorCode> = new Set([
  'RATE_LIMITED',
  'TIMEOUT',
  'UNAVAILABLE',
]);

export type Fetched<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ExecutionFailure };

export type Loaded<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly origin: 'cache' | 'source';
      /** Another caller had already asked. */
      readonly coalesced: boolean;
      /** Why an expired value is returned. Absent when the value is current. */
      readonly stale?: ExecutionFailure;
    }
  | { readonly ok: false; readonly error: ExecutionFailure; readonly coalesced: boolean };

export interface Lifetime {
  /** Zero or less keeps the value out of the cache, and one already in it unused. */
  readonly freshMs: number;
  /** How long after that the value may stand in for a source that fails. */
  readonly staleMs: number;
}

export interface LoadRequest<T> {
  readonly key: string;
  /** Ends the wait of this caller alone. */
  readonly signal: AbortSignal;
  /** Also applies to a value that was stored while another lifetime was in force. */
  lifetime(value: T): Lifetime;
  /**
   * Whether the source has refused its content since this request was made, whatever it was asked for.
   * From then on no older value is used, and an answer that was on its way is not kept. The key must
   * tell requests from before a refusal apart from later ones.
   */
  withdrawn?(): boolean;
  /** `signal` aborts once no caller is waiting any more. Bounds its own time. */
  fetch(signal: AbortSignal): Promise<Fetched<T>>;
}

export interface ResponseCache<T> {
  /** Never rejects. */
  load(request: LoadRequest<T>): Promise<Loaded<T>>;
}

export interface Encoded {
  readonly text: string;
  /** Whether it may leave this process. Without it, it may not. */
  readonly shareable?: () => boolean;
}

export interface ResponseCacheOptions<T> {
  readonly store: CacheStore;
  readonly clock: Clock;
  /** Jitter source in [0, 1). */
  readonly random: () => number;
  /** Returns `undefined` for a value that must not be stored. */
  readonly encode: (value: T) => Encoded | undefined;
  /** Validates what a store returned. `undefined` counts as a miss. */
  readonly decode: (stored: unknown) => T | undefined;
}

type Settled<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly origin: 'cache' | 'source';
      readonly stale?: ExecutionFailure;
    }
  | { readonly ok: false; readonly error: ExecutionFailure };

interface FlightState<T> {
  readonly abandon: AbortController;
  /** An expired value, once the store has returned one. */
  expired: { readonly value: T; readonly staleUntil: number } | undefined;
  readonly withdrawn: () => boolean;
  waiting: number;
}

interface Flight<T> extends FlightState<T> {
  /** Never rejects. */
  readonly result: Promise<Settled<T>>;
}

/** The result, or `undefined` if the signal aborts first. The work must not reject. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const onAbort = () => {
      resolve(undefined);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    });
  });
}

/**
 * Answers from the store while a value is current. Otherwise asks once, however many callers want
 * the same key, and falls back to an expired value if the source fails for a passing reason.
 */
export function createResponseCache<T>(options: ResponseCacheOptions<T>): ResponseCache<T> {
  const { store, clock, random, encode, decode } = options;
  const flights = new Map<string, Flight<T>>();

  async function lookUp(request: LoadRequest<T>) {
    const text = await store.get(request.key);
    if (text === undefined) return undefined;
    let entry: unknown;
    try {
      entry = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { storedAt, freshUntil: chosen, value: stored } = entry as JsonObject;
    const value = decode(stored);
    if (value === undefined || typeof storedAt !== 'number' || typeof chosen !== 'number') {
      return undefined;
    }
    const { freshMs, staleMs } = request.lifetime(value);
    if (freshMs <= 0) return undefined;
    const freshUntil = Math.min(chosen, storedAt + freshMs);
    const fresh = clock.now() < freshUntil;
    return { value, fresh, staleUntil: freshUntil + staleMs };
  }

  async function keep(key: string, value: T, { freshMs, staleMs }: Lifetime): Promise<void> {
    const encoded = freshMs > 0 ? encode(value) : undefined;
    if (encoded === undefined) {
      // An older value must not outlive a newer one that is not kept.
      await store.delete(key);
      return;
    }
    const { text, ...options } = encoded;
    const fresh = Math.ceil(freshMs * (1 - JITTER * random()));
    const now = clock.now();
    const times = `"storedAt":${String(now)},"freshUntil":${String(now + fresh)}`;
    await store.set(key, `{${times},"value":${text}}`, fresh + staleMs, options);
  }

  async function settle(request: LoadRequest<T>, flight: FlightState<T>): Promise<Settled<T>> {
    const { signal } = flight.abandon;
    const found = await lookUp(request);
    if (found?.fresh === true && !flight.withdrawn()) {
      return { ok: true, value: found.value, origin: 'cache' };
    }
    flight.expired = found;
    if (signal.aborted) return { ok: false, error: failure('CANCELLED') };

    const fetched = await request.fetch(signal);
    if (fetched.ok) {
      const { value } = fetched;
      if (!flight.withdrawn()) await keep(request.key, value, request.lifetime(value));
      return { ok: true, value, origin: 'source' };
    }
    if (REFUSALS.has(fetched.error.code)) {
      // At once, for callers whose time runs out while the store is busy.
      flight.expired = undefined;
      await store.delete(request.key);
    }
    return fallBack(flight, fetched.error);
  }

  function fallBack(flight: FlightState<T>, error: ExecutionFailure): Settled<T> {
    const { expired } = flight;
    const usable = expired !== undefined && clock.now() < expired.staleUntil && !flight.withdrawn();
    if (!usable || !STALE_IF.has(error.code)) return { ok: false, error };
    return { ok: true, value: expired.value, origin: 'cache', stale: error };
  }

  function start(request: LoadRequest<T>): Flight<T> {
    const state: FlightState<T> = {
      abandon: new AbortController(),
      expired: undefined,
      withdrawn: () => request.withdrawn?.() ?? false,
      waiting: 0,
    };
    const result = settle(request, state).catch((): Settled<T> => ({
      ok: false,
      error: failure('INTERNAL'),
    }));
    return Object.assign(state, { result });
  }

  return {
    load: async (request) => {
      const { key, signal } = request;
      const running = flights.get(key);
      const coalesced = running !== undefined;
      const flight = running ?? start(request);
      if (!coalesced) flights.set(key, flight);

      flight.waiting += 1;
      const settled = await untilAborted(flight.result, signal);
      flight.waiting -= 1;
      // A flight nobody waits for has either landed or is called off. A later caller starts anew.
      if (flight.waiting === 0 && flights.get(key) === flight) {
        flights.delete(key);
        if (settled === undefined) flight.abandon.abort();
      }
      const own = () => fallBack(flight, failure(isTimeout(signal) ? 'TIMEOUT' : 'CANCELLED'));
      return { ...(settled ?? own()), coalesced };
    },
  };
}
