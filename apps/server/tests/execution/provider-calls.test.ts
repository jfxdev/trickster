import { ProviderError, releaseRef, searchQuerySchema } from '@trickstarr/sdk';
import { DEFAULT_SEARCH, type ExecutionOutcome } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCounters } from '../../src/application/instrumentation.js';
import { createProviderCalls, MAX_UNRETURNED } from '../../src/application/provider-calls.js';
import {
  after,
  createFakeExecutor,
  hang,
  untilEnded,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';

const NOW = 1_750_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const SAMPLE = { id: 'sample', version: '1.0.0' };
const OTHER = { id: 'other', version: '1.0.0' };
const QUERY = searchQuerySchema.parse({ category: 'movie', title: 'paper' });
const REF = releaseRef('sample:1');
const OPERATIONS = ['search', 'resolve', 'health'] as const;
type Operation = (typeof OPERATIONS)[number];
type Behavior = NonNullable<FakeProvider['health']>;

/** A provider that behaves the same in every operation. */
const everywhere = (behavior: Behavior, id = 'sample'): FakeProvider => ({
  manifest: { id },
  search: (_query, call) => behavior(call),
  resolve: (_ref, call) => behavior(call),
  health: behavior,
});

function start(limits: Partial<typeof DEFAULT_SEARCH>, ...providers: readonly FakeProvider[]) {
  const executor = createFakeExecutor(...providers);
  const counters = createCounters();
  const calls = createProviderCalls({
    executor,
    clock: { now: () => Date.now() },
    instrumentation: counters,
    limits: { ...DEFAULT_SEARCH, ...limits },
  });
  const run = (
    operation: Operation,
    provider = SAMPLE,
    signal = new AbortController().signal,
  ): Promise<ExecutionOutcome<unknown>> => {
    if (operation === 'search') return calls.search(provider, QUERY, signal);
    if (operation === 'resolve') return calls.resolve(provider, REF, signal);
    return calls.health(provider, signal);
  };
  return {
    calls,
    executor,
    run,
    reached: () => executor.calls.map(({ id, request }) => `${id} ${request.operation}`),
    status: () => executor.providers()[0],
    counts: () => counters.snapshot().counts,
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const codes = (outcomes: readonly ExecutionOutcome<unknown>[]) =>
  outcomes.map((outcome) => (outcome.ok ? 'ok' : outcome.error.code));

describe('concurrency', () => {
  it('limits one provider over all operations', async () => {
    const { run, reached, status } = start(
      { concurrency: 8, providerConcurrency: 2 },
      everywhere(untilEnded),
    );
    const signals = OPERATIONS.map(() => new AbortController());
    const all = OPERATIONS.map((name, index) => run(name, SAMPLE, signals[index]?.signal));
    await settle();
    expect(reached()).toEqual(['sample search', 'sample resolve']);
    expect(status()).toMatchObject({ active: 2 });

    signals[0]?.abort();
    await settle();
    expect(reached()).toEqual(['sample search', 'sample resolve', 'sample health']);
    for (const signal of signals) signal.abort();
    expect(codes(await Promise.all(all))).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
  });

  it('limits all providers together over all operations', async () => {
    const { run, reached } = start(
      { concurrency: 2, providerConcurrency: 1 },
      everywhere(untilEnded),
      everywhere(untilEnded, 'other'),
      everywhere(untilEnded, 'third'),
    );
    void run('search');
    void run('resolve', OTHER);
    void run('health', { ...SAMPLE, id: 'third' });
    await settle();
    expect(reached()).toEqual(['sample search', 'other resolve']);
  });

  it('lets a resolution of one provider pass the backlog of searches of another', async () => {
    const { run, reached } = start(
      { concurrency: 1, providerConcurrency: 1 },
      everywhere(() => after(10, () => ({ items: [] }))),
      everywhere(() => after(10, () => ({ items: [] })), 'other'),
    );
    for (let index = 0; index < 5; index += 1) void run('search');
    void run('resolve', OTHER);
    await vi.advanceTimersByTimeAsync(25);
    // Two providers take turns, so it is among the next two calls, not behind all five.
    expect(reached().slice(0, 3)).toContain('other resolve');
  });

  it('has one bounded queue for all operations', async () => {
    const { run } = start(
      { concurrency: 1, providerConcurrency: 1, queueSize: 2 },
      everywhere(() => after(10, () => ({ items: [] }))),
      everywhere(untilEnded, 'other'),
    );
    void run('search');
    const waiting = [run('search'), run('search', OTHER)];
    expect(codes(await Promise.all(OPERATIONS.map((name) => run(name, OTHER))))).toEqual([
      'UNAVAILABLE',
      'UNAVAILABLE',
      'UNAVAILABLE',
    ]);
    await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH.providerTimeoutMs);
    expect(codes(await Promise.all(waiting))).toEqual(['ok', 'TIMEOUT']);
  });
});

describe('deadlines and cancellation', () => {
  it.each(OPERATIONS)('counts the wait for a slot in the time for a %s', async (name) => {
    const { run, reached } = start(
      { concurrency: 1, providerTimeoutMs: 100 },
      everywhere(() => after(80, () => ({ items: [] }))),
      everywhere(untilEnded, 'other'),
    );
    void run('search');
    const waited = run(name, OTHER);
    await vi.advanceTimersByTimeAsync(80);
    expect(reached()).toEqual(['sample search', `other ${name}`]);
    await vi.advanceTimersByTimeAsync(20);
    expect(codes([await waited])).toEqual(['TIMEOUT']);
    expect(Date.now()).toBe(NOW + 100);
  });

  it.each(OPERATIONS)('drops a cancelled %s from the queue', async (name) => {
    const { run, reached } = start({ concurrency: 1 }, everywhere(untilEnded));
    void run('search');
    const caller = new AbortController();
    const waiting = run(name, SAMPLE, caller.signal);
    await settle();
    caller.abort();
    expect(codes([await waiting])).toEqual(['CANCELLED']);
    expect(reached()).toEqual(['sample search']);
  });

  it('refuses what waits and what is still to come once closed, in every operation', async () => {
    const { calls, run } = start({ concurrency: 1 }, everywhere(untilEnded));
    const running = run('search');
    const waiting = run('resolve');
    calls.close();
    const later = OPERATIONS.map((name) => run(name));
    expect(codes(await Promise.all([waiting, ...later]))).toEqual(Array(4).fill('UNAVAILABLE'));
    await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH.providerTimeoutMs);
    expect(codes([await running])).toEqual(['TIMEOUT']);
  });
});

describe('providers that do not return', () => {
  const limits = { concurrency: 8, providerConcurrency: 2, providerTimeoutMs: 100 };

  it('share one budget between the operations', async () => {
    const { run, reached, status } = start(
      limits,
      everywhere(hang),
      everywhere(untilEnded, 'other'),
    );
    const given = [run('search'), run('resolve')];
    await vi.advanceTimersByTimeAsync(100);
    given.push(run('health'), run('search'));
    await vi.advanceTimersByTimeAsync(100);
    expect(codes(await Promise.all(given))).toEqual(Array(4).fill('TIMEOUT'));
    expect(status()).toMatchObject({ active: 0, abandoned: MAX_UNRETURNED });

    expect(codes(await Promise.all(OPERATIONS.map((name) => run(name))))).toEqual(
      Array(3).fill('UNAVAILABLE'),
    );
    expect(reached()).toHaveLength(MAX_UNRETURNED);
    // Only the provider that is stuck pays for it.
    void run('health', OTHER);
    await settle();
    expect(reached().at(-1)).toBe('other health');
  });

  it('never exceed the budget, however many calls are admitted at once', async () => {
    const { run, status } = start(
      { ...limits, concurrency: 16, providerConcurrency: 4, queueSize: 100 },
      everywhere(hang),
    );
    let most = 0;
    const all = Array.from({ length: 60 }, (_, index) => run(OPERATIONS[index % 3] ?? 'search'));
    for (let step = 0; step < 40; step += 1) {
      const { active = 0, abandoned = 0 } = status() ?? {};
      most = Math.max(most, active + abandoned);
      await vi.advanceTimersByTimeAsync(5);
    }
    expect(most).toBe(MAX_UNRETURNED);
    expect(codes(await Promise.all(all))).not.toContain('ok');
    expect(status()).toMatchObject({ active: 0, abandoned: MAX_UNRETURNED });
  });

  it('count while others are still awaited, so that a race cannot admit one too many', async () => {
    const { run, reached, status } = start(limits, everywhere(hang));
    const quick = (name: Operation) => {
      const caller = new AbortController();
      const outcome = run(name, SAMPLE, caller.signal);
      return { caller, outcome };
    };
    // Three given up, none awaited.
    for (const name of OPERATIONS) {
      const { caller, outcome } = quick(name);
      await settle();
      caller.abort();
      await outcome;
    }
    expect(status()).toMatchObject({ active: 0, abandoned: 3 });

    // There are two slots, but room for one call only.
    const both = [run('search'), run('resolve')];
    await settle();
    expect(status()).toMatchObject({ active: 1, abandoned: 3 });
    expect(reached()).toHaveLength(4);
    expect(codes([await (both[1] ?? hang())])).toEqual(['UNAVAILABLE']);
  });

  it('are called again once enough of them have returned', async () => {
    const { run, status } = start(
      limits,
      everywhere(() => after(250, () => ({ items: [] }))),
    );
    const first = [run('search'), run('search'), run('search'), run('search')];
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(first);
    // Two ran and the others waited until the same deadline.
    expect(status()).toMatchObject({ abandoned: 2 });
    void run('resolve');
    void run('health');
    await vi.advanceTimersByTimeAsync(100);
    expect(codes([await run('search')])).toEqual(['UNAVAILABLE']);
    await vi.advanceTimersByTimeAsync(50);
    expect(status()).toMatchObject({ abandoned: 2 });
    void run('search');
    await settle();
    expect(status()).toMatchObject({ active: 1, abandoned: 2 });
  });
});

describe('providers that are out of service', () => {
  it.each(OPERATIONS)('refuse a %s at once, without a place in the queue', async (name) => {
    const { run, reached, counts } = start(
      { concurrency: 1, queueSize: 0 },
      everywhere(untilEnded),
      { ...everywhere(hang, 'other'), enabled: false },
    );
    void run('search');
    await settle();
    expect(codes([await run(name, OTHER)])).toEqual(['PROVIDER_DISABLED']);
    expect(reached()).toEqual(['sample search']);
    expect(counts()).toMatchObject({ [`provider-call/${name}/other/PROVIDER_DISABLED`]: 1 });
  });

  it('say so to what waits, even if their calls never return', async () => {
    const { executor, run, reached, status } = start(
      { concurrency: MAX_UNRETURNED, providerConcurrency: MAX_UNRETURNED },
      everywhere(hang),
    );
    const running = Array.from({ length: MAX_UNRETURNED }, () => run('search'));
    await settle();
    const waiting = OPERATIONS.map((name) => run(name));
    const drained = executor.drain('sample', 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await drained;
    expect(codes(await Promise.all([...running, ...waiting]))).toEqual(
      Array(MAX_UNRETURNED + 3).fill('PROVIDER_STOPPED'),
    );
    expect(status()).toMatchObject({ lifecycle: 'stopped', abandoned: MAX_UNRETURNED });
    expect(reached()).toHaveLength(MAX_UNRETURNED);
  });

  it('let what runs finish, and refuse what waits, once they are drained', async () => {
    const { calls, executor, run, reached } = start(
      { providerConcurrency: 1 },
      everywhere(() => after(100, () => ({ items: [] }))),
      everywhere(() => ({ items: [] }), 'other'),
    );
    const running = run('search');
    const waiting = OPERATIONS.map((name) => run(name));
    await settle();
    const drained = executor.drain('sample', 1000);
    expect(codes(await Promise.all(OPERATIONS.map((name) => run(name))))).toEqual(
      Array(3).fill('PROVIDER_STOPPED'),
    );
    await vi.advanceTimersByTimeAsync(100);
    await drained;
    expect(codes([await running])).toEqual(['ok']);
    expect(codes(await Promise.all(waiting))).toEqual(Array(3).fill('PROVIDER_STOPPED'));
    expect(reached()).toEqual(['sample search']);
    // Nobody else is affected.
    expect(codes([await run('search', OTHER)])).toEqual(['ok']);
    // Once the service itself is stopping, that is what everybody hears.
    calls.close();
    expect(codes([await run('search'), await run('search', OTHER)])).toEqual([
      'UNAVAILABLE',
      'UNAVAILABLE',
    ]);
  });
});

describe('providers that block the process', () => {
  it.each(OPERATIONS)('cannot be interrupted, but a late %s is a TIMEOUT', async (name) => {
    let took = 150;
    const { run, status } = start(
      { providerTimeoutMs: 100, providerConcurrency: 1 },
      // As if a loop had kept every timer from firing.
      everywhere(() => {
        vi.setSystemTime(Date.now() + took);
        if (name === 'search') return { items: [] };
        return { status: 'healthy', checkedAt: Date.now() };
      }),
    );
    expect(codes([await run(name)])).toEqual(['TIMEOUT']);
    // It has returned, so nothing stays counted and the slot is free.
    expect(status()).toMatchObject({ active: 0, abandoned: 0 });
    took = 0;
    if (name !== 'resolve') expect(codes([await run(name)])).toEqual(['ok']);
  });
});

describe('refusals of a source', () => {
  it.each(
    OPERATIONS.flatMap((name) =>
      (['ACCESS_DENIED', 'CHALLENGE_REQUIRED'] as const).map((code) => [name, code] as const),
    ),
  )('counts a %s that was answered with %s', async (name, code) => {
    const { calls, run } = start(
      {},
      everywhere(() => {
        throw new ProviderError(code, 'No');
      }),
    );
    expect(calls.refusals(SAMPLE)).toBe(0);
    await run(name);
    expect(calls.refusals(SAMPLE)).toBe(1);
    await run(name);
    expect(calls.refusals(SAMPLE)).toBe(2);
    expect(calls.refusals(OTHER)).toBe(0);
  });

  it('does not take an outage or a rate limit for one', async () => {
    let code: 'UNAVAILABLE' | 'RATE_LIMITED' = 'UNAVAILABLE';
    const { calls, run } = start(
      {},
      everywhere(() => {
        throw new ProviderError(code, 'No');
      }),
    );
    await run('search');
    code = 'RATE_LIMITED';
    await run('search');
    expect(calls.refusals(SAMPLE)).toBe(0);
  });
});

it('counts every operation, but no provider that is not registered', async () => {
  const { run, counts } = start({}, {});
  for (const name of OPERATIONS) await run(name);
  expect(codes([await run('resolve', { id: 'gone', version: '1.0.0' })])).toEqual([
    'UNKNOWN_PROVIDER',
  ]);
  const counted = JSON.stringify(counts());
  for (const name of OPERATIONS) expect(counted).toContain(name);
  expect(counted).not.toContain('gone');
});
