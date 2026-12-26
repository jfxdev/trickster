import {
  ProviderError,
  type Clock,
  type ProviderErrorCode,
  type SourceHealth,
} from '@trickstarr/sdk';
import { retryHint, type Impact } from './failure.js';

export const BREAKER_STATES = ['closed', 'open', 'half-open'] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];
export type CircuitReset =
  'reset' | 'unchanged' | 'busy' | 'cooldown' | 'protected' | 'unavailable';

type Reason = 'failures' | 'rate-limited' | 'challenge' | 'denied';

interface Suspension {
  readonly code: ProviderErrorCode;
  readonly health: SourceHealth;
  readonly baseMs: number;
  readonly maxMs: number;
}

const MINUTE = 60_000;

const SUSPENSIONS: Readonly<Record<Reason, Suspension>> = {
  failures: { code: 'UNAVAILABLE', health: 'unavailable', baseMs: 30_000, maxMs: 10 * MINUTE },
  'rate-limited': {
    code: 'RATE_LIMITED',
    health: 'rate-limited',
    baseMs: MINUTE,
    maxMs: 60 * MINUTE,
  },
  challenge: {
    code: 'CHALLENGE_REQUIRED',
    health: 'blocked',
    baseMs: 15 * MINUTE,
    maxMs: 24 * 60 * MINUTE,
  },
  denied: { code: 'ACCESS_DENIED', health: 'blocked', baseMs: 5 * MINUTE, maxMs: 24 * 60 * MINUTE },
};

export const FAILURE_THRESHOLD = 5;

export interface Ticket {
  readonly generation: number;
  readonly probe: boolean;
}

export interface SourceSnapshot {
  readonly health: SourceHealth;
  readonly breaker: BreakerState;
  /** Time left before another attempt is allowed. */
  readonly retryAfterMs: number | null;
}

export interface SourceState {
  /** Throws if the source is suspended. */
  check(): void;
  /** Like `check`, and claims the single probe of a recovering source. */
  admit(): Ticket;
  /**
   * Throws if the source was suspended after the ticket was handed out, even if that cooldown has
   * run out: only a newly admitted call may try the source again.
   */
  assertCurrent(ticket: Ticket): void;
  settle(ticket: Ticket, impact: Impact, retryAfterMs?: number): void;
  snapshot(): SourceSnapshot;
  reset(): CircuitReset;
}

/**
 * Circuit breaker and cooldown of one source. Once suspended, a source stays closed to traffic
 * until the cooldown passes, and then lets exactly one request through to find out.
 */
export function createSourceState(clock: Clock): SourceState {
  let suspended: { reason: Reason; until: number; protected: boolean } | undefined;
  // Why tickets of an earlier generation were overtaken, kept after the source has recovered.
  let latest: Reason = 'failures';
  let probing = false;
  let failures = 0;
  let strikes = 0;
  let generation = 0;

  function check(): void {
    if (suspended === undefined) return;
    const { reason, until } = suspended;
    const wait = until - clock.now();
    if (wait <= 0 && !probing) return;
    throw new ProviderError(SUSPENSIONS[reason].code, 'The source is suspended', {
      retry: retryHint(Math.max(wait, 1000)),
    });
  }

  function suspend(reason: Reason, retryAfterMs: number | undefined): void {
    latest = reason;
    const { baseMs, maxMs } = SUSPENSIONS[reason];
    // Requests that were already in flight extend a suspension without escalating it.
    const extending = suspended !== undefined && suspended.until > clock.now();
    const level = extending ? Math.max(0, strikes - 1) : strikes;
    const wait = retryHint(retryAfterMs ?? Math.min(maxMs, baseMs * 2 ** level)).retryAfterMs;
    const until = clock.now() + Math.max(wait, 1000);
    // An ordinary failure during recovery may change the cooldown, but cannot make it resettable.
    suspended = {
      reason,
      until: extending ? Math.max(suspended?.until ?? 0, until) : until,
      protected: reason !== 'failures' || suspended?.protected === true,
    };
    if (extending) return;
    strikes += 1;
    generation += 1;
    failures = 0;
    probing = false;
  }

  return {
    check,
    admit: () => {
      check();
      if (suspended === undefined) return { generation, probe: false };
      probing = true;
      return { generation, probe: true };
    },
    assertCurrent: (ticket) => {
      if (ticket.generation === generation) return;
      const wait = (suspended?.until ?? 0) - clock.now();
      throw new ProviderError(SUSPENSIONS[latest].code, 'The source was suspended meanwhile', {
        retry: retryHint(Math.max(wait, 1000)),
      });
    },
    settle: (ticket, impact, retryAfterMs) => {
      const current = ticket.generation === generation;
      if (current && ticket.probe) probing = false;
      if (impact === 'rate-limited' || impact === 'challenge' || impact === 'denied') {
        suspend(impact, retryAfterMs);
        return;
      }
      if (!current) return;
      if (impact === 'success') {
        suspended = undefined;
        failures = 0;
        strikes = 0;
      } else if (impact === 'failure') {
        failures += 1;
        if (retryAfterMs !== undefined || ticket.probe || failures >= FAILURE_THRESHOLD) {
          suspend('failures', retryAfterMs);
        }
      }
    },
    reset: () => {
      if (suspended !== undefined) {
        if (suspended.protected) return 'protected';
        if (suspended.until > clock.now()) return 'cooldown';
        if (probing) return 'busy';
      } else if (failures === 0) {
        return 'unchanged';
      }
      suspended = undefined;
      failures = 0;
      strikes = 0;
      generation += 1;
      return 'reset';
    },
    snapshot: () => {
      if (suspended === undefined) {
        const health = failures > 0 ? 'degraded' : 'healthy';
        return { health, breaker: 'closed', retryAfterMs: null };
      }
      const { reason, until } = suspended;
      const wait = until - clock.now();
      return {
        health: SUSPENSIONS[reason].health,
        breaker: wait > 0 ? 'open' : 'half-open',
        retryAfterMs: wait > 0 ? wait : null,
      };
    },
  };
}
