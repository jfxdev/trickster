import { ProviderError, releaseRef, searchQuerySchema } from '@trickstarr/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCounters } from '../../src/application/instrumentation.js';
import { createProviderCalls, MAX_UNRETURNED } from '../../src/application/provider-calls.js';
import {
  createDiagnosticHistory,
  createProviderDiagnostics,
  RECENT_FAILURE_LIMIT,
  type DiagnosticAction,
} from '../../src/application/provider-diagnostics.js';
import { DEFAULT_SEARCH } from '../../src/application/search/settings.js';
import {
  createFakeExecutor,
  fakeRelease,
  hang,
  untilEnded,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';

const provider = { id: 'sample', version: '1.0.0' };
const search = { action: 'search', title: 'Folded Paper', category: 'movie' } as const;
const health = { action: 'health' } as const;
const reset = { action: 'reset' } as const;
const reference = releaseRef('sample:1');
const signal = () => new AbortController().signal;
const NOW = 1_750_000_000_000;
const clock = { now: () => Date.now() };

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

function setup(...fixtures: readonly FakeProvider[]) {
  const executor = createFakeExecutor(...fixtures);
  const counters = createCounters();
  const history = createDiagnosticHistory(clock);
  const calls = createProviderCalls({
    executor,
    clock,
    instrumentation: {
      record: (event) => {
        counters.record(event);
        history.record(event);
      },
    },
    limits: { ...DEFAULT_SEARCH, concurrency: 1, providerConcurrency: 1, queueSize: 1 },
  });
  const diagnosticsFor = (network?: Parameters<typeof createProviderDiagnostics>[0]['network']) =>
    createProviderDiagnostics({ calls, counters, history, network });
  const diagnostics = diagnosticsFor();
  const run = (action: DiagnosticAction, abort = signal(), id = provider.id) =>
    diagnostics.run(id, action, abort);
  return { calls, executor, inspect: (id: string) => diagnostics.inspect(id), run, diagnosticsFor };
}

describe('provider diagnostics through shared admission', () => {
  it('shares the only slot and queue with resolution and respects queued cancellation', async () => {
    const { calls, executor, inspect, run } = setup({ resolve: (_ref, call) => untilEnded(call) });
    const resolving = new AbortController();
    const checking = new AbortController();
    const inFlight = calls.resolve(provider, reference, resolving.signal);
    await vi.advanceTimersByTimeAsync(0);
    const queued = run(health, checking.signal);
    expect(await run(search)).toMatchObject({ kind: 'failure', code: 'UNAVAILABLE' });
    expect(executor.calls.map(({ request }) => request.operation)).toEqual(['resolve']);

    checking.abort();
    expect(await queued).toMatchObject({ kind: 'failure', code: 'CANCELLED' });
    resolving.abort();
    await inFlight;
    expect(await run(health)).toEqual({ kind: 'health', status: 'healthy', checkedAt: NOW });
    expect(inspect(provider.id)).toMatchObject({
      active: 0,
      abandoned: 0,
      metrics: [
        { operation: 'search', count: 1, succeeded: 0 },
        { operation: 'resolve', count: 1, succeeded: 0 },
        { operation: 'health', count: 2, succeeded: 1 },
      ],
    });
  });

  it('refuses circuit reset while the provider is queued behind another provider', async () => {
    const { calls, diagnosticsFor } = setup(
      {},
      { manifest: { id: 'other' }, resolve: (_ref, call) => untilEnded(call) },
    );
    const resetCircuit = vi.fn(() => 'reset' as const);
    const diagnostics = diagnosticsFor({
      resetCircuit,
      status: (providerId) => ({
        providerId,
        health: 'unavailable',
        breaker: 'half-open',
        retryAfterMs: null,
        active: 0,
        queued: 0,
      }),
    });
    const blocking = new AbortController();
    const pending = new AbortController();
    const other = calls.resolve({ ...provider, id: 'other' }, reference, blocking.signal);
    await vi.advanceTimersByTimeAsync(0);
    const queued = calls.health(provider, pending.signal);
    expect(diagnostics.inspect(provider.id)).toMatchObject({ active: 0, abandoned: 0 });
    expect(await diagnostics.run(provider.id, reset, signal())).toEqual({
      kind: 'reset',
      status: 'busy',
    });
    expect(resetCircuit).not.toHaveBeenCalled();

    pending.abort();
    await queued;
    expect(await diagnostics.run(provider.id, reset, signal())).toEqual({
      kind: 'reset',
      status: 'reset',
    });
    expect(resetCircuit).toHaveBeenCalledExactlyOnceWith(provider.id);
    blocking.abort();
    await other;
  });

  it('does not run diagnostics above the shared abandoned-operation limit', async () => {
    const { calls, executor, inspect, run } = setup({ search: hang, resolve: hang, health: hang });
    const query = searchQuerySchema.parse({ title: search.title, category: search.category });
    const work = [
      (abort: AbortSignal) => calls.search(provider, query, abort),
      (abort: AbortSignal) => calls.resolve(provider, reference, abort),
      (abort: AbortSignal) => run(health, abort),
      (abort: AbortSignal) => run(search, abort),
    ];
    expect(work).toHaveLength(MAX_UNRETURNED);
    for (const start of work) {
      const controller = new AbortController();
      const waiting = start(controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await waiting;
    }
    expect(inspect(provider.id)?.abandoned).toBe(MAX_UNRETURNED);
    expect(await run(health)).toMatchObject({ kind: 'failure', code: 'UNAVAILABLE' });
    expect(await run(search)).toMatchObject({ kind: 'failure', code: 'UNAVAILABLE' });
    expect(executor.calls).toHaveLength(MAX_UNRETURNED);
  });

  it('refuses disabled and draining providers without reaching their code', async () => {
    const { calls, executor, inspect, run } = setup(
      { search: (_query, call) => untilEnded(call) },
      { manifest: { id: 'off' }, enabled: false },
    );
    const creating = new AbortController();
    const active = run(search, creating.signal);
    await vi.advanceTimersByTimeAsync(0);
    const draining = executor.drain(provider.id, 5000);
    expect(inspect(provider.id)?.lifecycle).toBe('draining');
    for (const command of [health, search]) {
      expect(await run(command)).toMatchObject({ kind: 'failure', code: 'PROVIDER_STOPPED' });
      expect(await run(command, signal(), 'off')).toMatchObject({
        kind: 'failure',
        code: 'PROVIDER_DISABLED',
      });
    }
    expect(await run(reset)).toEqual({ kind: 'reset', status: 'unavailable' });
    expect(await run(reset, signal(), 'off')).toEqual({ kind: 'reset', status: 'unavailable' });
    expect(executor.calls).toHaveLength(1);
    creating.abort();
    await active;
    await draining;
    expect(inspect(provider.id)?.lifecycle).toBe('stopped');

    calls.close();
    expect(await run(health)).toMatchObject({ kind: 'failure', code: 'UNAVAILABLE' });
  });
});

describe('safe diagnostic summaries', () => {
  it('validates the query and takes one small page without returning provider data', async () => {
    const { run, executor } = setup({
      manifest: {
        capabilities: {
          transports: ['http'],
          pagination: { mode: 'cursor', maxPageSize: 2 },
          searchFields: [],
        },
      },
      search: () => ({
        items: [fakeRelease('https://fixture.example/?token=secret')],
        nextCursor: 'secret-cursor',
      }),
      health: () => ({
        status: 'degraded',
        checkedAt: NOW,
        message: 'Hidden upstream detail',
        retry: { retryAfterMs: 1000 },
      }),
    });
    expect(await run({ ...search, title: '  ' })).toMatchObject({
      kind: 'failure',
      code: 'INVALID_QUERY',
    });
    expect(await run({ ...search, category: 'series' })).toMatchObject({
      kind: 'failure',
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(await run(search)).toEqual({ kind: 'search', count: 1, hasMore: true });
    expect(executor.calls).toMatchObject([
      { request: { operation: 'search', query: { pageSize: 2, cursor: null } } },
    ]);
    expect(await run(health)).toEqual({ kind: 'health', status: 'degraded', checkedAt: NOW });
    expect(await run(reset, AbortSignal.abort())).toMatchObject({
      kind: 'failure',
      code: 'CANCELLED',
    });
    expect(await run(health, signal(), 'unknown')).toBeUndefined();
  });

  it('retains only recent typed failures for each provider', async () => {
    const { inspect, run } = setup(
      {
        search: () => {
          throw new ProviderError('PARSE_FAILED', '<html>secret details</html>');
        },
      },
      { manifest: { id: 'other' } },
    );
    for (let index = 0; index < RECENT_FAILURE_LIMIT + 2; index += 1) {
      await run(search);
      vi.advanceTimersByTime(1);
    }
    expect(inspect('missing')).toBeUndefined();
    expect(inspect('other')?.errors).toEqual([]);
    expect(inspect(provider.id)).toMatchObject({
      manifestValid: true,
      errors: Array.from({ length: RECENT_FAILURE_LIMIT }, (_, index) => ({
        operation: 'search',
        code: 'PARSE_FAILED',
        at: NOW + RECENT_FAILURE_LIMIT + 1 - index,
      })),
      metrics: [
        { operation: 'search', count: RECENT_FAILURE_LIMIT + 2, succeeded: 0 },
        expect.anything(),
        expect.anything(),
      ],
    });
    expect(JSON.stringify(inspect(provider.id))).not.toContain('secret details');
  });
});
