import { ProviderError } from '@trickstarr/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { abortError, sleep, SourceFailure } from '../../src/application/network/failure.js';
import type { OperationalEvent } from '../../src/application/instrumentation.js';
import {
  createGovernor,
  type Attempt,
  type GovernedCall,
} from '../../src/application/network/governor.js';
import { DEFAULT_LIMITS, type NetworkLimits } from '../../src/application/network/limits.js';
import {
  backoffMs,
  createRetryBudget,
  parseRetryAfter,
} from '../../src/application/network/retry.js';
import { createScheduler, type SlotKind } from '../../src/application/network/scheduler.js';
import {
  createSourceState,
  FAILURE_THRESHOLD,
} from '../../src/application/network/source-state.js';
import { createRateLimiter } from '../../src/application/network/token-bucket.js';

const clock = { now: () => Date.now() };
const signal = () => new AbortController().signal;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('rate limiter', () => {
  const rate = { requestsPerSecond: 1, burst: 2 };
  const take = (limiter: ReturnType<typeof createRateLimiter>, ...keys: string[]) => {
    const result = limiter.reserve(
      keys.map((key) => ({ key, rate })),
      Number.MAX_SAFE_INTEGER,
    );
    return result.granted ? result.delayMs : -1;
  };

  it('allows a burst, then spaces requests in order', () => {
    const limiter = createRateLimiter(clock);
    expect([1, 2, 3, 4].map(() => take(limiter, 'a'))).toEqual([0, 0, 1000, 2000]);
    expect(take(limiter, 'b')).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect([1, 2, 3].map(() => take(limiter, 'a'))).toEqual([0, 0, 1000]);
  });

  it('waits for the slowest of several buckets', () => {
    const limiter = createRateLimiter(clock);
    take(limiter, 'host');
    take(limiter, 'host');
    expect(take(limiter, 'source', 'host')).toBe(1000);
  });

  it('takes nothing when the wait would be too long, and gives back what is cancelled', () => {
    const limiter = createRateLimiter(clock);
    take(limiter, 'a');
    take(limiter, 'a');
    expect(limiter.reserve([{ key: 'a', rate }], Date.now() + 500)).toEqual({
      granted: false,
      retryAfterMs: 1000,
    });
    const third = limiter.reserve([{ key: 'a', rate }], Date.now() + 5000);
    expect(third).toMatchObject({ granted: true, delayMs: 1000 });
    if (third.granted) third.cancel();
    expect(take(limiter, 'a')).toBe(1000);
  });
});

describe('rate limiter reservations', () => {
  const buckets = [{ key: 'a', rate: { requestsPerSecond: 1, burst: 1 } }];
  const reserve = (limiter: ReturnType<typeof createRateLimiter>) => {
    const result = limiter.reserve(buckets, Number.MAX_SAFE_INTEGER);
    if (!result.granted) throw new Error('refused');
    return result;
  };

  it('keeps later places when an earlier waiter gives up', () => {
    const limiter = createRateLimiter(clock);
    reserve(limiter);
    const second = reserve(limiter);
    expect(reserve(limiter).delayMs).toBe(2000);
    second.cancel();
    expect(reserve(limiter).delayMs).toBe(3000);
  });
});

describe('scheduler', () => {
  const build = (queueSize = 10, http = 1, browser = 1) =>
    createScheduler({ slots: { http, browser }, queueSize });
  const request = (providerId: string, kind: SlotKind = 'http', maxPerSource = 1) => ({
    providerId,
    kind,
    maxPerSource,
    signal: signal(),
  });

  it('gives sources turns, so a backlog cannot starve another source', async () => {
    const scheduler = build(10, 1);
    const order: string[] = [];
    const run = async (providerId: string) => {
      const release = await scheduler.acquire(request(providerId, 'http', 4));
      order.push(providerId);
      release();
      release();
    };
    const first = await scheduler.acquire(request('busy', 'http', 4));
    const waiting = ['busy', 'busy', 'busy', 'quiet'].map(run);
    first();
    await Promise.all(waiting);
    expect(order).toEqual(['busy', 'quiet', 'busy', 'busy']);
  });

  it('limits each source and each kind of slot separately', async () => {
    const scheduler = build(10, 2, 1);
    await scheduler.acquire(request('a'));
    const second = scheduler.acquire(request('a'));
    await scheduler.acquire(request('b', 'browser'));
    void scheduler.acquire(request('c', 'browser')).catch(() => undefined);
    await scheduler.acquire(request('d'));
    expect(scheduler.stats('a')).toEqual({ active: 1, queued: 1 });
    expect(scheduler.stats('c')).toEqual({ active: 0, queued: 1 });
    void second.catch(() => undefined);
  });

  it('reports its load', async () => {
    const scheduler = build(1, 1, 2);
    const release = await scheduler.acquire(request('a'));
    void scheduler.acquire(request('b')).catch(() => undefined);
    await expect(scheduler.acquire(request('c'))).rejects.toThrow('full');
    const browser = { used: 0, size: 2 };
    const slots = { http: { used: 1, size: 1 }, browser };
    expect(scheduler.load()).toEqual({ queued: 1, queueSize: 1, refused: 1, slots });
    scheduler.close();
    release();
    expect(scheduler.load()).toMatchObject({ queued: 0, refused: 1, slots: { http: { used: 0 } } });
  });

  it('rejects what does not fit in the queue', async () => {
    const scheduler = build(1);
    await scheduler.acquire(request('a'));
    void scheduler.acquire(request('b')).catch(() => undefined);
    await expect(scheduler.acquire(request('c'))).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'The request queue is full',
    });
  });

  it('allows no waiting with a queue of zero, but still admits free slots', async () => {
    const scheduler = build(0);
    const release = await scheduler.acquire(request('a'));
    await expect(scheduler.acquire(request('b'))).rejects.toThrow('full');
    release();
  });

  it('forgets a queued call that is cancelled', async () => {
    const scheduler = build();
    const release = await scheduler.acquire(request('a'));
    const controller = new AbortController();
    const waiting = scheduler.acquire({ ...request('b'), signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(scheduler.stats('b').queued).toBe(0);
    await expect(
      scheduler.acquire({ ...request('c'), signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
  });

  it('refuses queued and new work on close, and reports when idle', async () => {
    const scheduler = build();
    await scheduler.idle();
    const release = await scheduler.acquire(request('a'));
    const waiting = scheduler.acquire(request('b'));
    const refused = expect(waiting).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    scheduler.close();
    await refused;
    await expect(scheduler.acquire(request('c'))).rejects.toThrow('shutting down');
    const idle = vi.fn();
    void scheduler.idle().then(idle);
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toHaveBeenCalled();
  });
});

describe('source state', () => {
  const failTimes = (state: ReturnType<typeof createSourceState>, times: number) => {
    for (let i = 0; i < times; i += 1) state.settle(state.admit(), 'failure');
  };
  const MINUTE = 60_000;

  it('opens after repeated failures and closes again after one good probe', () => {
    const state = createSourceState(clock);
    failTimes(state, FAILURE_THRESHOLD - 1);
    expect(state.snapshot()).toMatchObject({ health: 'degraded', breaker: 'closed' });
    failTimes(state, 1);
    expect(state.snapshot()).toEqual({
      health: 'unavailable',
      breaker: 'open',
      retryAfterMs: 30_000,
    });
    expect(() => {
      state.check();
    }).toThrow(expect.objectContaining({ code: 'UNAVAILABLE', retry: { retryAfterMs: 30_000 } }));

    vi.advanceTimersByTime(30_000);
    expect(state.snapshot()).toMatchObject({ breaker: 'half-open', retryAfterMs: null });
    const probe = state.admit();
    expect(probe.probe).toBe(true);
    expect(() => state.admit()).toThrow('suspended');
    state.settle(probe, 'success');
    expect(state.snapshot()).toMatchObject({ health: 'healthy', breaker: 'closed' });
  });

  it('resets ordinary faults only when their cooldown and any recovery probe have ended', () => {
    const state = createSourceState(clock);
    expect(state.reset()).toBe('unchanged');
    failTimes(state, FAILURE_THRESHOLD);
    expect(state.reset()).toBe('cooldown');
    vi.advanceTimersByTime(30_000);
    const probe = state.admit();
    expect(state.reset()).toBe('busy');
    state.settle(probe, 'neutral');
    expect(state.reset()).toBe('reset');
    expect(state.snapshot()).toEqual({ health: 'healthy', breaker: 'closed', retryAfterMs: null });
    expect(state.admit().probe).toBe(false);
    failTimes(state, FAILURE_THRESHOLD);
    expect(state.snapshot().retryAfterMs).toBe(30_000);
  });

  it.each([
    ['rate-limited', 60_000],
    ['challenge', 900_000],
    ['denied', 300_000],
  ] as const)('retains %s restrictions until a recovery probe succeeds', (reason, cooldown) => {
    const state = createSourceState(clock);
    state.settle(state.admit(), reason);
    expect(state.reset()).toBe('protected');
    expect(state.snapshot().retryAfterMs).toBe(cooldown);
    vi.advanceTimersByTime(cooldown);
    expect(state.reset()).toBe('protected');
    const probe = state.admit();
    expect(probe.probe).toBe(true);
    expect(() => state.admit()).toThrow('suspended');
    state.settle(probe, 'failure');
    expect(state.snapshot()).toEqual({
      health: 'unavailable',
      breaker: 'open',
      retryAfterMs: 60_000,
    });
    vi.advanceTimersByTime(60_000);
    expect(state.snapshot().breaker).toBe('half-open');
    expect(state.reset()).toBe('protected');
    state.settle(state.admit(), 'success');
    expect(state.reset()).toBe('unchanged');
  });

  it('forgets failures after a success', () => {
    const state = createSourceState(clock);
    failTimes(state, FAILURE_THRESHOLD - 1);
    state.settle(state.admit(), 'success');
    failTimes(state, FAILURE_THRESHOLD - 1);
    expect(state.snapshot().breaker).toBe('closed');
  });

  it('doubles the cooldown when the probe fails', () => {
    const state = createSourceState(clock);
    failTimes(state, FAILURE_THRESHOLD);
    vi.advanceTimersByTime(30_000);
    failTimes(state, 1);
    expect(state.snapshot()).toMatchObject({ breaker: 'open', retryAfterMs: 60_000 });
  });

  it('lets another probe through after a probe that told nothing', () => {
    const state = createSourceState(clock);
    state.settle(state.admit(), 'denied');
    vi.advanceTimersByTime(5 * MINUTE);
    state.settle(state.admit(), 'neutral');
    expect(state.admit().probe).toBe(true);
  });

  it.each([
    ['rate-limited', 'RATE_LIMITED', 'rate-limited', MINUTE],
    ['challenge', 'CHALLENGE_REQUIRED', 'blocked', 15 * MINUTE],
    ['denied', 'ACCESS_DENIED', 'blocked', 5 * MINUTE],
  ] as const)('suspends a %s source at once', (impact, code, health, cooldown) => {
    const state = createSourceState(clock);
    state.settle(state.admit(), impact);
    expect(state.snapshot()).toEqual({ health, breaker: 'open', retryAfterMs: cooldown });
    expect(() => {
      state.check();
    }).toThrow(expect.objectContaining({ code }));
  });

  it('honors the wait the source asks for, within a week', () => {
    const state = createSourceState(clock);
    state.settle(state.admit(), 'rate-limited', 10_000_000);
    expect(state.snapshot().retryAfterMs).toBe(10_000_000);
    const other = createSourceState(clock);
    other.settle(other.admit(), 'rate-limited', 9e12);
    expect(other.snapshot().retryAfterMs).toBe(604_800_000);
  });

  it('extends, without escalating, for requests already in flight', () => {
    const state = createSourceState(clock);
    const [first, second, third] = [state.admit(), state.admit(), state.admit()];
    state.settle(first, 'denied');
    state.settle(second, 'denied');
    state.settle(third, 'success');
    expect(state.snapshot()).toMatchObject({ breaker: 'open', retryAfterMs: 5 * MINUTE });
    vi.advanceTimersByTime(5 * MINUTE);
    state.settle(state.admit(), 'denied');
    expect(state.snapshot().retryAfterMs).toBe(10 * MINUTE);
  });
});

describe('retries', () => {
  it('backs off exponentially with jitter, up to a cap', () => {
    expect([0, 1, 2, 10].map((n) => backoffMs(n, 0))).toEqual([250, 500, 1000, 4000]);
    expect(backoffMs(0, 0.999_999)).toBe(500);
  });

  it('reads Retry-After in both forms', () => {
    const now = Date.parse('Fri, 25 Dec 2026 00:00:00 GMT');
    expect(parseRetryAfter(' 120 ', now)).toBe(120_000);
    expect(parseRetryAfter('Fri, 25 Dec 2026 00:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Thu, 24 Dec 2026 00:00:00 GMT', now)).toBe(0);
    for (const value of [undefined, '', '-1', '1.5', 'soon', 'Xyz, nonsense']) {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    }
  });

  it('gives each source a bounded budget per window', () => {
    const budget = createRetryBudget(clock, 2, 1000);
    expect([1, 2, 3].map(() => budget.take('a'))).toEqual([true, true, false]);
    expect(budget.take('b')).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(budget.take('a')).toBe(true);
  });
});

describe('failures', () => {
  it('distinguishes a deadline from a cancellation', async () => {
    const expired = AbortSignal.abort(new DOMException('late', 'TimeoutError'));
    expect(abortError(expired).code).toBe('TIMEOUT');
    expect(abortError(AbortSignal.abort()).code).toBe('CANCELLED');
    await expect(sleep(10, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('governor', () => {
  const policy = { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 };
  const call = (extra: Partial<GovernedCall> = {}): GovernedCall => ({
    providerId: 'a',
    policy,
    kind: 'http',
    signal: signal(),
    deadline: Date.now() + 60_000,
    idempotent: true,
    ...extra,
  });
  const build = (limits: Partial<NetworkLimits> = {}, onChange?: () => void) =>
    createGovernor({
      clock,
      limits: { ...DEFAULT_LIMITS, ...limits },
      random: () => 0,
      ...(onChange === undefined ? {} : { onChange }),
    });
  const transient = () =>
    new SourceFailure('UNAVAILABLE', 'flaky', { impact: 'failure', transient: true });

  it('resets idle source failures without restoring spent rate tokens', async () => {
    const onChange = vi.fn();
    const governor = build({ maxRetries: 0, burst: 1 }, onChange);
    const pending = governor.run(call(), async (attempt) => {
      await attempt.pace('source.example');
      await sleep(20, attempt.signal);
      throw transient();
    });
    const result = expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(0);
    expect(governor.resetCircuit('a')).toBe('busy');
    await vi.advanceTimersByTimeAsync(20);
    await result;
    expect(governor.resetCircuit('a')).toBe('reset');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ health: 'healthy' }));
    const sent = vi.fn();
    const next = governor.run(call(), async (attempt) => {
      await attempt.pace('source.example');
      sent();
    });
    await vi.advanceTimersByTimeAsync(900);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await next;
    expect(sent).toHaveBeenCalledOnce();
    await governor.close(0);
    expect(governor.resetCircuit('a')).toBe('unavailable');
  });

  it('paces requests by the stricter of the server and the source', async () => {
    const governor = build();
    const times: number[] = [];
    const start = Date.now();
    const all = Promise.all(
      [1, 2, 3].map(() =>
        governor.run(call(), async (attempt) => {
          await attempt.pace('h.example');
          times.push(Date.now() - start);
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await all;
    expect(times).toEqual([0, 1000, 2000]);
  });

  it('does not let one slow source hold up another', async () => {
    const governor = build();
    const slow = governor.run(call(), async (attempt) => {
      await attempt.pace('a.example');
      await attempt.pace('a.example');
    });
    const quick = vi.fn();
    void governor
      .run(call({ providerId: 'b' }), (attempt) => attempt.pace('b.example'))
      .then(quick);
    await vi.advanceTimersByTimeAsync(0);
    expect(quick).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await slow;
  });

  it('keeps all sources within the global rate', async () => {
    const governor = build({ globalRequestsPerSecond: 1, globalBurst: 1 });
    const times: number[] = [];
    const start = Date.now();
    const all = Promise.all(
      ['a', 'b'].map((providerId) =>
        governor.run(call({ providerId }), async (attempt) => {
          await attempt.pace(`${providerId}.example`);
          times.push(Date.now() - start);
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(2000);
    await all;
    expect(times).toEqual([0, 1000]);
  });

  it('gives up at once when the rate limit leaves no time', async () => {
    const governor = build();
    const result = governor.run(call({ deadline: Date.now() + 500 }), async (attempt) => {
      await attempt.pace('h.example');
      await attempt.pace('h.example');
    });
    await expect(result).rejects.toMatchObject({ code: 'TIMEOUT', retry: { retryAfterMs: 1000 } });
    expect(governor.status('a')).toMatchObject({ health: 'healthy', active: 0 });
  });

  it('cancels a wait for the rate limit without blaming the source', async () => {
    const governor = build();
    const controller = new AbortController();
    const result = governor.run(call({ signal: controller.signal }), async (attempt) => {
      await attempt.pace('h.example');
      await attempt.pace('h.example');
    });
    const cancelled = expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await cancelled;
    expect(governor.status('a').health).toBe('healthy');
  });

  it('bounds the operation by its own deadline, and blames a silent source', async () => {
    const governor = build({ deadlineMs: 2000 });
    const result = governor.run(call(), ({ signal: bounded }) => sleep(60_000, bounded));
    const late = expect(result).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(2000);
    await late;
    expect(governor.status('a').health).toBe('degraded');
  });

  it('retries transient failures with backoff', async () => {
    const governor = build();
    const task = vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue('ok');
    const result = governor.run(call(), task);
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe('ok');
    expect(task).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['attempts are used up', {}, {}, 3],
    ['the request is not idempotent', { idempotent: false }, {}, 1],
    ['retries are disabled', {}, { maxRetries: 0 }, 1],
  ] as const)('stops retrying when %s', async (_name, extra, limits, times) => {
    const governor = build(limits);
    const task = vi.fn().mockRejectedValue(transient());
    const failed = expect(governor.run(call(extra), task)).rejects.toThrow('flaky');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(task).toHaveBeenCalledTimes(times);
  });

  it('spends a bounded retry budget', async () => {
    const governor = build({ maxRetries: 3 });
    const task = vi.fn().mockRejectedValue(transient());
    for (let i = 0; i < 4; i += 1) {
      const failed = expect(governor.run(call(), task)).rejects.toThrow('flaky');
      await vi.advanceTimersByTimeAsync(5000);
      await failed;
    }
    // Four operations and ten retries.
    expect(task).toHaveBeenCalledTimes(14);
  });

  it('opens the circuit and then fails without running or queueing', async () => {
    const changes = vi.fn();
    const governor = build({ maxRetries: 0 }, changes);
    const task = vi.fn().mockRejectedValue(transient());
    for (let i = 0; i < FAILURE_THRESHOLD; i += 1) {
      await expect(governor.run(call(), task)).rejects.toThrow('flaky');
    }
    await expect(governor.run(call(), task)).rejects.toThrow('suspended');
    expect(task).toHaveBeenCalledTimes(FAILURE_THRESHOLD);
    expect(governor.status('a')).toMatchObject({ health: 'unavailable', breaker: 'open' });
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('refuses a queued call once the source is suspended', async () => {
    const governor = build();
    let fail: (error: Error) => void = () => undefined;
    const first = governor.run(
      call(),
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const task = vi.fn();
    const second = governor.run(call(), task);
    const both = Promise.all([
      expect(first).rejects.toThrow('denied'),
      expect(second).rejects.toMatchObject({ code: 'ACCESS_DENIED' }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    fail(new SourceFailure('ACCESS_DENIED', 'denied', { impact: 'denied' }));
    await both;
    expect(task).not.toHaveBeenCalled();
  });

  it('spaces a source from when it sent, after a wait for the global rate', async () => {
    const governor = build({ globalRequestsPerSecond: 8, globalBurst: 1 });
    const times: number[] = [];
    const start = Date.now();
    const other = governor.run(call({ providerId: 'b' }), (attempt) => attempt.pace('b.example'));
    const mine = governor.run(call(), async (attempt) => {
      for (let i = 0; i < 2; i += 1) {
        await attempt.pace('a.example');
        times.push(Date.now() - start);
      }
    });
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all([other, mine]);
    expect(times).toEqual([125, 1125]);
  });

  it('spaces concurrent calls of a source from when they send', async () => {
    const governor = build({
      sourceConcurrency: 2,
      globalRequestsPerSecond: 8,
      globalBurst: 1,
    });
    const times: number[] = [];
    const start = Date.now();
    const other = governor.run(call({ providerId: 'b' }), (attempt) => attempt.pace('b.example'));
    const mine = [1, 2].map(() =>
      governor.run(call({ policy: { ...policy, maxConcurrency: 2 } }), async (attempt) => {
        await attempt.pace('a.example');
        times.push(Date.now() - start);
      }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all([other, ...mine]);
    expect(times).toEqual([125, 1125]);
  });

  describe('with many requests at once in one call, as a page makes', () => {
    const quick = { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 };

    it('spaces them all, in the order they were asked for', async () => {
      const governor = build();
      const sent: [number, number][] = [];
      const start = Date.now();
      const page = governor.run(call({ kind: 'browser', policy: quick }), (attempt) =>
        Promise.all(
          [1, 2, 3, 4].map(async (n) => {
            await attempt.pace(n % 2 === 0 ? 'a.example' : 'b.example');
            sent.push([n, Date.now() - start]);
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(3000);
      await page;
      expect(sent).toEqual([
        [1, 0],
        [2, 1000],
        [3, 2000],
        [4, 3000],
      ]);
    });

    it('lets another source take its turn at the global rate', async () => {
      const governor = build({
        requestsPerSecond: 10,
        burst: 20,
        globalRequestsPerSecond: 1,
        globalBurst: 1,
      });
      const roomyPolicy = { requestsPerSecond: 10, burst: 20, maxConcurrency: 1 };
      const order: string[] = [];
      const page = governor.run(call({ kind: 'browser', policy: roomyPolicy }), (attempt) =>
        Promise.all(
          Array.from({ length: 10 }, async () => {
            await attempt.pace('a.example');
            order.push('page');
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      const other = governor.run(call({ providerId: 'b' }), async (attempt) => {
        await attempt.pace('b.example');
        order.push('other');
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all([page, other]);
      expect(order.slice(0, 3)).toEqual(['page', 'page', 'other']);
      expect(order).toHaveLength(11);
    });

    it('drops only the request that was given up', async () => {
      const governor = build();
      const given = new AbortController();
      const start = Date.now();
      const page = governor.run(call({ kind: 'browser', policy: quick }), async (attempt) => {
        const outcomes = [
          attempt.pace('a.example'),
          attempt.pace('a.example', given.signal),
          attempt.pace('a.example', AbortSignal.abort()),
          attempt.pace('a.example'),
        ].map((pace) =>
          pace.then(
            () => Date.now() - start,
            (error: unknown) => (error as ProviderError).code,
          ),
        );
        return Promise.all(outcomes);
      });
      await vi.advanceTimersByTimeAsync(500);
      given.abort();
      await vi.advanceTimersByTimeAsync(3000);
      await expect(page).resolves.toEqual([0, 'CANCELLED', 'CANCELLED', 1000]);
    });

    it('leaves no debt behind when the page is cancelled', async () => {
      const governor = build();
      const controller = new AbortController();
      const page = governor.run(
        call({ kind: 'browser', policy: quick, signal: controller.signal }),
        (attempt) => Promise.all(Array.from({ length: 20 }, () => attempt.pace('a.example'))),
      );
      const cancelled = expect(page).rejects.toMatchObject({ code: 'CANCELLED' });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await cancelled;

      const next = vi.fn();
      void governor.run(call(), (attempt) => attempt.pace('a.example')).then(next);
      await vi.advanceTimersByTimeAsync(900);
      expect(next).toHaveBeenCalled();
    });

    it('does not blame the source for a deadline that our own rate used up', async () => {
      const governor = build({ deadlineMs: 2500 });
      const page = governor.run(call({ kind: 'browser', policy: quick }), (attempt) =>
        Promise.all([
          sleep(60_000, attempt.signal),
          attempt.pace('a.example'),
          attempt.pace('a.example'),
          attempt.pace('a.example'),
          attempt.pace('a.example').catch(() => sleep(60_000, attempt.signal)),
        ]),
      );
      const refused = expect(page).rejects.toMatchObject({ code: 'TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2500);
      await refused;
    });

    it('blames the source for one spent waiting for its answers', async () => {
      const governor = build({ deadlineMs: 2500 });
      const page = governor.run(call({ kind: 'browser', policy: quick }), async (attempt) => {
        await Promise.all([attempt.pace('a.example'), attempt.pace('a.example')]);
        await sleep(60_000, attempt.signal);
      });
      const late = expect(page).rejects.toMatchObject({ code: 'TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2500);
      await late;
      expect(governor.status('a').health).toBe('degraded');
    });
  });

  const roomy = { sourceConcurrency: 2, requestsPerSecond: 100, burst: 100 };
  const concurrent = () =>
    call({ policy: { requestsPerSecond: 100, burst: 100, maxConcurrency: 2 } });

  it.each([
    ['while it is still suspended', undefined],
    ['even after the cooldown has run out', 0],
  ])('sends no retry once another call had the source suspended, %s', async (_name, cooldown) => {
    const events: OperationalEvent[] = [];
    const governor = createGovernor({
      clock,
      limits: { ...DEFAULT_LIMITS, ...roomy },
      random: () => 0,
      record: (event) => events.push(event),
    });
    let sent = 0;
    const retried = governor.run(concurrent(), async (attempt) => {
      // Two requests at once, as a page has. The call still counts once.
      await Promise.all([attempt.pace('h.example'), attempt.pace('h.example')]);
      sent += 1;
      // Backs off for longer than the shortest cooldown lasts.
      throw new SourceFailure('UNAVAILABLE', 'busy', {
        impact: 'failure',
        transient: true,
        retryAfterMs: 2000,
      });
    });
    // Refused after the other call has sent once, and while it backs off.
    const denied = governor.run(concurrent(), async ({ signal: bounded }) => {
      await sleep(100, bounded);
      throw new SourceFailure('ACCESS_DENIED', 'denied', {
        impact: 'denied',
        retryAfterMs: cooldown,
      });
    });
    const both = Promise.all([
      expect(retried).rejects.toMatchObject({ code: 'ACCESS_DENIED' }),
      expect(denied).rejects.toThrow('denied'),
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    await both;
    expect(sent).toBe(1);
    expect(events.filter(({ type }) => type === 'source-refused')).toEqual([
      { type: 'source-refused', providerId: 'a', reason: 'suspended' },
    ]);
    expect(events.filter(({ type }) => type === 'source-retry')).toEqual([]);
  });

  it('counts a retry once it is sent, and none that was cancelled before', async () => {
    const record = vi.fn();
    const limits = { ...DEFAULT_LIMITS, ...roomy, maxRetries: 1 };
    const governor = createGovernor({ clock, limits, random: () => 0, record });
    const retries = () =>
      record.mock.calls.filter(([event]) => (event as OperationalEvent).type === 'source-retry');
    const flaky = async (attempt: Attempt) => {
      await attempt.pace('h.example');
      await attempt.pace('cdn.example');
      throw transient();
    };
    const caller = new AbortController();
    const cancelled = expect(
      governor.run(call({ signal: caller.signal }), flaky),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    // Long enough for both requests, but not for the back-off.
    await vi.advanceTimersByTimeAsync(1000);
    caller.abort();
    await cancelled;
    expect(retries()).toHaveLength(0);

    const failed = expect(governor.run(concurrent(), flaky)).rejects.toThrow('flaky');
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(retries()).toHaveLength(1);
  });

  it('reports a recovery that another call overlapped', async () => {
    const health: string[] = [];
    const governor = createGovernor({
      clock,
      limits: { ...DEFAULT_LIMITS, ...roomy, maxRetries: 0 },
      onChange: (status) => health.push(status.health),
    });
    const failing = governor.run(concurrent(), () => Promise.reject(transient()));
    const working = governor.run(concurrent(), ({ signal: bounded }) => sleep(100, bounded));
    const failed = expect(failing).rejects.toThrow('flaky');
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([failed, working]);
    expect(health).toEqual(['degraded', 'healthy']);
  });

  it('passes on SDK errors and hides unexpected ones', async () => {
    const governor = build();
    const parse = new ProviderError('PARSE_FAILED', 'x');
    await expect(governor.run(call(), () => Promise.reject(parse))).rejects.toBe(parse);
    await expect(
      governor.run(call(), () => Promise.reject(new TypeError('secret detail'))),
    ).rejects.toMatchObject({ code: 'INTERNAL', message: 'The request failed' });
    expect(governor.status('a').health).toBe('healthy');
  });

  it('lets running work finish while draining', async () => {
    const governor = build();
    const running = governor.run(call(), ({ signal: bounded }) =>
      sleep(100, bounded).then(() => 'done'),
    );
    await vi.advanceTimersByTimeAsync(0);
    const closing = governor.close(5000);
    await vi.advanceTimersByTimeAsync(100);
    await expect(running).resolves.toBe('done');
    await closing;
    await expect(governor.run(call(), vi.fn())).rejects.toThrow('shutting down');
  });

  it('aborts what outlives the grace period', async () => {
    const governor = build();
    const running = governor.run(call(), ({ signal: bounded }) => sleep(20_000, bounded));
    const aborted = expect(running).rejects.toThrow('shutting down');
    await vi.advanceTimersByTimeAsync(0);
    const closing = governor.close(100);
    await vi.advanceTimersByTimeAsync(100);
    await aborted;
    await closing;
  });
});
