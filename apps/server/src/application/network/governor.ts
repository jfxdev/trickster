import { isProviderError, ProviderError, type Clock, type RatePolicy } from '@trickstarr/sdk';
import type { OperationalEvent, RecordOperation } from '../instrumentation.js';
import { abortError, isTimeout, retryHint, sleep, SourceFailure, type Impact } from './failure.js';
import type { NetworkLimits } from './limits.js';
import { backoffMs, createRetryBudget } from './retry.js';
import { createScheduler, type SchedulerLoad, type SlotKind } from './scheduler.js';
import {
  createSourceState,
  type CircuitReset,
  type SourceSnapshot,
  type SourceState,
} from './source-state.js';
import { createRateLimiter, type Bucket } from './token-bucket.js';

export interface GovernedCall {
  readonly providerId: string;
  /** What the source asks for. The server's limits apply where they are stricter. */
  readonly policy: RatePolicy;
  readonly kind: SlotKind;
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
  /** Only an idempotent request may be tried again. A render never is: see ADR 003. */
  readonly idempotent: boolean;
}

export interface Attempt {
  readonly signal: AbortSignal;
  readonly deadline: number;
  /**
   * Waits until a request to `host` is allowed. Call it before every request. Requests of one call
   * take turns, so a page with many of them never holds more than one place at a time.
   * @param signal ends the wait of this request alone.
   */
  pace(host: string, signal?: AbortSignal): Promise<void>;
}

type Wait = Omit<Attempt, 'pace'>;

export interface SourceStatus extends SourceSnapshot {
  readonly providerId: string;
  readonly active: number;
  readonly queued: number;
}

export interface Governor {
  run<T>(call: GovernedCall, task: (attempt: Attempt) => Promise<T>): Promise<T>;
  status(providerId: string): SourceStatus;
  load(): SchedulerLoad<SlotKind>;
  resetCircuit(providerId: string): CircuitReset;
  /** Refuses new work, lets running work finish within `graceMs`, then aborts it. */
  close(graceMs: number): Promise<void>;
}

export interface GovernorOptions {
  readonly clock: Clock;
  readonly limits: NetworkLimits;
  /** Jitter source in [0, 1). */
  readonly random?: () => number;
  /** Called when the health of a source changes. */
  readonly onChange?: (status: SourceStatus) => void;
  readonly record?: RecordOperation;
}

type RefusalReason = Extract<OperationalEvent, { readonly type: 'source-refused' }>['reason'];
type Refuse = (reason: RefusalReason) => void;

const shutdownError = () => new ProviderError('UNAVAILABLE', 'The service is shutting down');

/** The single place where requests are admitted, paced, retried and accounted for. */
export function createGovernor(options: GovernorOptions): Governor {
  const { clock, limits, random = Math.random, onChange, record = () => undefined } = options;
  const sources = new Map<string, SourceState>();
  // One limiter hands out turns. The other counts the same buckets as requests actually leave.
  const turns = createRateLimiter(clock);
  const sent = createRateLimiter(clock);
  const budget = createRetryBudget(clock);
  const shutdown = new AbortController();
  let closing = false;
  const scheduler = createScheduler({
    slots: { http: limits.httpConcurrency, browser: limits.browserContexts },
    queueSize: limits.queueSize,
  });

  const source = (providerId: string): SourceState => {
    let state = sources.get(providerId);
    if (state === undefined) {
      state = createSourceState(clock);
      sources.set(providerId, state);
    }
    return state;
  };
  const status = (providerId: string): SourceStatus => ({
    providerId,
    ...source(providerId).snapshot(),
    ...scheduler.stats(providerId),
  });

  const noTime = (retryAfterMs: number, refuse: Refuse) => {
    refuse('rate-limit');
    return new ProviderError('TIMEOUT', 'The rate limit leaves no time for the request', {
      retry: retryHint(retryAfterMs),
    });
  };

  /** Counts a call once for each reason, however many of its requests are held back. */
  function refusals(providerId: string): Refuse {
    const counted = new Set<RefusalReason>();
    return (reason) => {
      if (counted.has(reason)) return;
      counted.add(reason);
      record({ type: 'source-refused', providerId, reason });
    };
  }

  /** For what throws only if the source is suspended. */
  function unlessSuspended<T>(refuse: Refuse, check: () => T): T {
    try {
      return check();
    } catch (error) {
      refuse('suspended');
      throw error;
    }
  }

  async function takeTurn(buckets: readonly Bucket[], attempt: Wait, refuse: Refuse) {
    const reservation = turns.reserve(buckets, attempt.deadline);
    if (!reservation.granted) throw noTime(reservation.retryAfterMs, refuse);
    if (reservation.delayMs === 0) return;
    try {
      await sleep(reservation.delayMs, attempt.signal);
    } catch (error) {
      reservation.cancel();
      throw error;
    }
  }

  /**
   * Waits until a request may leave now. Nothing is taken until then, so a source that is held
   * back reserves nothing that others are waiting for.
   */
  async function leave(buckets: readonly Bucket[], attempt: Wait, refuse: Refuse) {
    for (;;) {
      const now = sent.reserve(buckets, clock.now());
      if (now.granted) return;
      if (clock.now() + now.retryAfterMs > attempt.deadline) {
        throw noTime(now.retryAfterMs, refuse);
      }
      await sleep(now.retryAfterMs, attempt.signal);
    }
  }

  async function execute<T>(
    call: GovernedCall,
    signal: AbortSignal,
    deadline: number,
    refuse: Refuse,
    task: (attempt: Attempt) => Promise<T>,
  ): Promise<T> {
    const { providerId, policy } = call;
    const state = source(providerId);
    const ticket = unlessSuspended(refuse, () => state.admit());
    const rate = {
      requestsPerSecond: Math.min(limits.requestsPerSecond, policy.requestsPerSecond),
      burst: Math.min(limits.burst, policy.burst),
    };
    const global = {
      requestsPerSecond: limits.globalRequestsPerSecond,
      burst: limits.globalBurst,
    };
    let retrying = false;
    const admit = async (host: string, wait: Wait) => {
      // It may have been given up while it stood in line.
      if (wait.signal.aborted) throw abortError(wait.signal);
      // The source's own buckets first: a slow source must not hold up the global one.
      const source = [
        { key: `provider:${providerId}`, rate },
        { key: `host:${host}`, rate },
      ];
      const shared = { key: 'global', rate: global };
      await takeTurn(source, wait, refuse);
      await takeTurn([shared], wait, refuse);
      // A wait on the global bucket may have brought this request close to the source's next.
      await leave([...source, shared], wait, refuse);
      // Another call may have had the source suspended since this one was admitted.
      unlessSuspended(refuse, () => {
        state.assertCurrent(ticket);
      });
      // Only now is something asked again. The back-off may have been the end of it.
      if (retrying) record({ type: 'source-retry', providerId });
      retrying = false;
    };
    // Time spent waiting for our own limits says nothing about the source.
    let waiting = 0;
    let line: Promise<void> = Promise.resolve();
    const attempt: Attempt = {
      signal,
      deadline,
      pace: async (host, own) => {
        const wait = {
          signal: own === undefined ? signal : AbortSignal.any([signal, own]),
          deadline,
        };
        const asked = clock.now();
        waiting += 1;
        const turn = line.then(() => admit(host, wait));
        line = turn.catch(() => undefined);
        try {
          await turn;
        } finally {
          // A deadline that ended the wait is judged below, where it must still count as ours.
          if (!signal.aborted) waiting -= 1;
          record({ type: 'wait', for: 'rate-limit', durationMs: clock.now() - asked });
        }
      },
    };

    let impact: Impact = 'neutral';
    let retryAfterMs: number | undefined;
    try {
      for (let retries = 0; ; retries += 1) {
        try {
          const value = await task(attempt);
          impact = 'success';
          return value;
        } catch (error) {
          if (signal.aborted) {
            if (shutdown.signal.aborted) throw shutdownError();
            if (isTimeout(signal) && waiting === 0) impact = 'failure';
            throw abortError(signal);
          }
          if (error instanceof SourceFailure) {
            const delay = Math.max(backoffMs(retries, random()), error.retry?.retryAfterMs ?? 0);
            const again =
              error.transient &&
              call.idempotent &&
              retries < limits.maxRetries &&
              clock.now() + delay < deadline &&
              budget.take(providerId);
            if (again) {
              await sleep(delay, signal);
              retrying = true;
              continue;
            }
            impact = error.impact;
            retryAfterMs = error.retry?.retryAfterMs;
            throw error;
          }
          if (isProviderError(error)) throw error;
          throw new ProviderError('INTERNAL', 'The request failed', { cause: error });
        }
      }
    } finally {
      // Read now, not on admission: other calls may have changed it meanwhile.
      const before = state.snapshot().health;
      state.settle(ticket, impact, retryAfterMs);
      record({ type: 'source-call', providerId, outcome: impact });
      if (state.snapshot().health !== before) onChange?.(status(providerId));
    }
  }

  return {
    status,
    load: () => scheduler.load(),
    resetCircuit: (providerId) => {
      if (closing) return 'unavailable';
      const { active, queued } = scheduler.stats(providerId);
      if (active > 0 || queued > 0) return 'busy';
      const result = source(providerId).reset();
      if (result === 'reset') onChange?.(status(providerId));
      return result;
    },
    run: async (call, task) => {
      if (shutdown.signal.aborted) throw shutdownError();
      // Fail at once, so that a suspended source cannot fill the queue.
      const refuse = refusals(call.providerId);
      unlessSuspended(refuse, () => {
        source(call.providerId).check();
      });

      const deadline = Math.min(call.deadline, clock.now() + limits.deadlineMs);
      const expiry = new AbortController();
      const timer = setTimeout(
        () => {
          expiry.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
        },
        Math.max(0, deadline - clock.now()),
      );
      const signal = AbortSignal.any([call.signal, shutdown.signal, expiry.signal]);
      try {
        const asked = clock.now();
        const release = await scheduler
          .acquire({
            providerId: call.providerId,
            kind: call.kind,
            maxPerSource: Math.min(limits.sourceConcurrency, call.policy.maxConcurrency),
            signal,
          })
          .finally(() => {
            record({ type: 'wait', for: 'source-slot', durationMs: clock.now() - asked });
          });
        try {
          return await execute(call, signal, deadline, refuse, task);
        } finally {
          release();
        }
      } finally {
        clearTimeout(timer);
      }
    },
    close: async (graceMs) => {
      closing = true;
      scheduler.close();
      const timer = setTimeout(() => {
        shutdown.abort();
      }, graceMs);
      try {
        await scheduler.idle();
      } finally {
        clearTimeout(timer);
        shutdown.abort();
      }
    },
  };
}
