import {
  ProviderError,
  type Clock,
  type ProviderErrorCode,
  type SourceHealth,
} from '@trickster/sdk';
import { retryHint, type Impact } from './failure.js';

export type BreakerState = 'closed' | 'open' | 'half-open';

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
  /** False once the source was suspended after the ticket was handed out. */
  isCurrent(ticket: Ticket): boolean;
  settle(ticket: Ticket, impact: Impact, retryAfterMs?: number): void;
  snapshot(): SourceSnapshot;
}

/**
 * Circuit breaker and cooldown of one source. Once suspended, a source stays closed to traffic
 * until the cooldown passes, and then lets exactly one request through to find out.
 */
export function createSourceState(clock: Clock): SourceState {
  let suspended: { reason: Reason; until: number } | undefined;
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
    const { baseMs, maxMs } = SUSPENSIONS[reason];
    // Requests that were already in flight extend a suspension without escalating it.
    const extending = suspended !== undefined && suspended.until > clock.now();
    const level = extending ? Math.max(0, strikes - 1) : strikes;
    const wait = retryHint(retryAfterMs ?? Math.min(maxMs, baseMs * 2 ** level)).retryAfterMs;
    const until = clock.now() + Math.max(wait, 1000);
    if (extending) {
      suspended = { reason, until: Math.max(suspended?.until ?? 0, until) };
      return;
    }
    suspended = { reason, until };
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
    isCurrent: (ticket) => ticket.generation === generation,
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
