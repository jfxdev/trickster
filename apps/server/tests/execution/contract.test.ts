import {
  createFakeLogger,
  createFixtureScraper,
  type FakeLogger,
} from '@trickstarr/provider-testing';
import {
  PROVIDER_ERROR_CODES,
  ProviderError,
  releaseRef,
  searchQuerySchema,
  type Provider,
  type ProviderContext,
} from '@trickstarr/sdk';
import {
  ajvConfigValidator,
  createInProcessExecutor,
  registerProviders,
  EXECUTION_ERROR_CODES,
  MAX_EXECUTION_MS,
  staticProviderLoader,
  type ProviderCall,
  type ProviderExecutor,
  type ProviderRequest,
} from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  after,
  answer,
  createFakeExecutor,
  fakeManifest,
  fakeRelease,
  hang,
  untilEnded,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

interface Started {
  readonly executor: ProviderExecutor;
  readonly logger: FakeLogger;
}

/** The same behavior behind the real registry, contexts and SDK interface. */
async function startInProcess(...providers: readonly FakeProvider[]): Promise<Started> {
  const logger = createFakeLogger();
  const loaded = providers.map((fake): Provider => {
    const manifest = fakeManifest(fake);
    const run = (request: ProviderRequest, { signal, deadline }: ProviderContext) =>
      answer(fake, { manifest, request, signal, deadline }) as Promise<never>;
    return {
      manifest,
      search: (query, context) => run({ operation: 'search', query }, context),
      resolve: (ref, context) => run({ operation: 'resolve', ref }, context),
      health: (context) => run({ operation: 'health' }, context),
    };
  });
  const registration = await registerProviders({
    loader: staticProviderLoader(loaded),
    settings: Object.fromEntries(
      providers.map((fake) => [fakeManifest(fake).id, { enabled: fake.enabled ?? true }]),
    ),
    validator: ajvConfigValidator,
    logger,
  });
  const executor = createInProcessExecutor({
    registration,
    contexts: {
      clock: { now: () => Date.now() },
      logger: () => logger,
      scrapers: {
        create: (manifest, { signal }) => createFixtureScraper({ manifest, signal }),
      },
    },
  });
  return { executor, logger };
}

function startFake(...providers: readonly FakeProvider[]): Promise<Started> {
  const executor = createFakeExecutor(...providers);
  return Promise.resolve({ executor, logger: executor.logger });
}

const SAMPLE = { id: 'sample', version: '1.0.0' };
const query = searchQuerySchema.parse({ category: 'movie', title: 'reel', pageSize: 2 });
const ref = releaseRef('sample:0');
const options = (timeoutMs = 1000, signal = new AbortController().signal) => ({
  signal,
  timeoutMs,
});
const failed = (code: string) => ({ ok: false, provider: SAMPLE, error: { code } });
const artifact = (overrides: object) => {
  const { category, metadata, infoHash } = fakeRelease('sample:0');
  return { category, metadata, infoHash, expiresAt: null, ...overrides };
};
const magnet = artifact({ type: 'magnet', uri: `magnet:?xt=urn:btih:${'a'.repeat(40)}` });

// Both executors must behave alike, or tests against the fake would prove nothing.
describe.each([
  ['in-process executor', startInProcess],
  ['fake executor', startFake],
])('%s', (_name, start) => {
  const statusOf = ({ executor }: Started) => executor.providers()[0];

  describe('results', () => {
    it('returns validated, frozen copies with the identity of the provider', async () => {
      const page = { items: [fakeRelease('sample:0', { attributes: { year: 2001 } })] };
      const { executor } = await start({ search: () => page, resolve: () => magnet });

      const found = await executor.search(SAMPLE, query, options());
      expect(found).toEqual({
        ok: true,
        provider: SAMPLE,
        value: { items: [{ ...page.items[0], provenance: {} }] },
      });
      expect(Object.isFrozen(found)).toBe(true);
      expect(Object.isFrozen(found.ok && found.value.items[0])).toBe(true);
      expect(await executor.resolve(SAMPLE, ref, options())).toMatchObject({
        ok: true,
        value: { type: 'magnet' },
      });
      expect(await executor.health(SAMPLE, options())).toEqual({
        ok: true,
        provider: SAMPLE,
        value: { status: 'healthy', checkedAt: Date.now() },
      });
    });

    it('accepts a manifest as identity, without repeating all of it', async () => {
      const started = await start({});
      const manifest = statusOf(started)?.manifest ?? SAMPLE;
      const outcome = await started.executor.search(manifest, query, options());
      expect(outcome.provider).toEqual(SAMPLE);
    });

    it('copies torrent bytes, which the provider could still change', async () => {
      const bytes = Buffer.from('d4:infoe');
      const { executor } = await start({ resolve: () => artifact({ type: 'torrent', bytes }) });
      const outcome = await executor.resolve(SAMPLE, ref, options());
      bytes.fill(0);
      expect(outcome).toMatchObject({ ok: true, value: { type: 'torrent' } });
      if (outcome.ok && outcome.value.type === 'torrent') {
        expect(new TextDecoder().decode(outcome.value.bytes)).toBe('d4:infoe');
      }
    });

    it.each<[string, FakeProvider, string]>([
      ['nothing', { search: () => undefined }, 'output: invalid_type'],
      ['an unknown field', { search: () => ({ items: [], secret: 1 }) }, 'unrecognized_keys'],
      [
        'an invalid release',
        { search: () => ({ items: [{ ...fakeRelease('a'), seeders: -1 }] }) },
        'items.0.seeders',
      ],
      [
        'more than was asked for',
        { search: () => ({ items: ['a', 'b', 'c'].map((id) => fakeRelease(id)) }) },
        'page size',
      ],
      [
        'another category',
        { search: () => ({ items: [fakeRelease('a', { category: 'game' })] }) },
        'category',
      ],
      ['an undeclared cursor', { search: () => ({ items: [], nextCursor: 'x' }) }, 'pagination'],
      [
        'a value that throws when read',
        {
          search: () => ({
            get items() {
              throw new InvalidRead();
            },
          }),
        },
        'threw an error',
      ],
    ])('refuses a page with %s', async (_what, provider, reason) => {
      const { executor, logger } = await start(provider);
      const outcome = await executor.search(SAMPLE, query, options());
      expect(outcome).toMatchObject(
        failed(reason.startsWith('threw') ? 'INTERNAL' : 'INVALID_OUTPUT'),
      );
      expect(logger.entries).toMatchObject([
        {
          level: 'warn',
          fields: {
            operation: 'search',
            version: '1.0.0',
            reason: expect.stringContaining(reason) as string,
          },
        },
      ]);
    });

    it('accepts a cursor when the manifest declares pagination', async () => {
      const { executor } = await start({
        manifest: {
          capabilities: {
            transports: ['http'],
            pagination: { mode: 'cursor', maxPageSize: 25 },
            searchFields: [],
          },
        },
        search: () => ({ items: [], nextCursor: 'next' }),
      });
      expect(await executor.search(SAMPLE, query, options())).toMatchObject({
        value: { nextCursor: 'next' },
      });
    });

    it('refuses an invalid artifact and an invalid probe', async () => {
      const { executor } = await start({
        resolve: () => ({ ...magnet, uri: 'https://other.example/file' }),
        health: () => ({ status: 'great' }),
      });
      expect(await executor.resolve(SAMPLE, ref, options())).toMatchObject(
        failed('INVALID_OUTPUT'),
      );
      expect(await executor.health(SAMPLE, options())).toMatchObject(failed('INVALID_OUTPUT'));
    });
  });

  describe('errors', () => {
    it.each(PROVIDER_ERROR_CODES.filter((code) => code !== 'CANCELLED'))(
      'keeps %s and its retry hint, but not the message',
      async (code) => {
        const error = new ProviderError(code, 'token=abc', { retry: { retryAfterMs: 5 } });
        const { executor, logger } = await start({ search: () => Promise.reject(error) });
        const outcome = await executor.search(SAMPLE, query, options());
        expect(outcome).toMatchObject({ error: { code, retry: { retryAfterMs: 5 } } });
        expect(JSON.stringify(outcome)).not.toContain('abc');
        expect(JSON.stringify(logger.entries)).not.toContain('abc');
      },
    );

    it('recognizes the error of a plugin with its own copy of the SDK', async () => {
      const foreign = Object.assign(new Error('x'), { name: 'ProviderError', code: 'NOT_FOUND' });
      const { executor, logger } = await start({ resolve: () => Promise.reject(foreign) });
      expect(await executor.resolve(SAMPLE, ref, options())).toEqual({
        ok: false,
        provider: SAMPLE,
        error: { code: 'NOT_FOUND', message: 'The source has no such release' },
      });
      expect(logger.entries).toMatchObject([
        { level: 'debug', fields: { reason: 'provider reported a typed error' } },
      ]);
    });

    const unreadable = new Proxy(new Error('x'), {
      get: () => {
        throw new Error('no');
      },
    });
    const { proxy: revoked, revoke } = Proxy.revocable(new Error('x'), {});
    revoke();
    it.each<[string, () => unknown, string]>([
      [
        'a provider-defined error name',
        () => Promise.reject(Object.assign(new Error('sensitive'), { name: 'secret' })),
        'threw an error',
      ],
      ['an ordinary error', () => Promise.reject(new TypeError('<html>')), 'threw TypeError'],
      [
        'an error thrown at once',
        () => {
          throw new RangeError('<html>');
        },
        'threw RangeError',
      ],
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the point
      ['a string', () => Promise.reject('<html>'), 'threw a non-error'],
      ['an unreadable error', () => Promise.reject(unreadable), 'threw an unreadable error'],
      ['a revoked proxy', () => Promise.reject(revoked), 'threw an unreadable error'],
      [
        'an unknown code',
        () => Promise.reject(Object.assign(new ProviderError('INTERNAL', 'x'), { code: 'NEW' })),
        'threw ProviderError',
      ],
      [
        'a cancellation nobody asked for',
        () => Promise.reject(new ProviderError('CANCELLED', 'x')),
        'reported a cancellation nobody asked for',
      ],
    ])('turns %s into INTERNAL', async (_what, search, reason) => {
      const { executor, logger } = await start({ search });
      expect(await executor.search(SAMPLE, query, options())).toMatchObject(failed('INTERNAL'));
      expect(logger.entries).toMatchObject([{ level: 'warn', fields: { reason } }]);
    });
  });

  describe('admission', () => {
    it.each([
      ['UNKNOWN_PROVIDER', { id: 'ghost', version: '1.0.0' }],
      ['UNKNOWN_PROVIDER', { id: '__proto__', version: '1.0.0' }],
      ['VERSION_MISMATCH', { id: 'sample', version: '1.0.1' }],
      ['PROVIDER_DISABLED', { id: 'off', version: '1.0.0' }],
    ])('answers %s for %j without running anything', async (code, provider) => {
      const health = vi.fn();
      const { executor } = await start(
        { health },
        { manifest: { id: 'off' }, enabled: false, health },
      );
      const outcome = await executor.health(provider, options());
      expect(outcome).toMatchObject({ ok: false, provider, error: { code } });
      expect(health).not.toHaveBeenCalled();
    });

    it('lists every provider with its lifecycle', async () => {
      const { executor } = await start({}, { manifest: { id: 'off' }, enabled: false });
      expect(executor.providers()).toMatchObject([
        { manifest: SAMPLE, lifecycle: 'ready', active: 0, abandoned: 0 },
        { manifest: { id: 'off' }, lifecycle: 'disabled' },
      ]);
    });
  });

  describe('cancellation and deadlines', () => {
    it.each([
      ['CANCELLED', options(1000, AbortSignal.abort())],
      ['TIMEOUT', options(0)],
      ['TIMEOUT', options(-5)],
      ['TIMEOUT', options(Number.NaN)],
    ])('answers %s before running the provider', async (code, call) => {
      const search = vi.fn();
      const { executor } = await start({ search });
      expect(await executor.search(SAMPLE, query, call)).toMatchObject(failed(code));
      expect(search).not.toHaveBeenCalled();
    });

    it('cancels at once, and ignores a late result', async () => {
      const controller = new AbortController();
      const started = await start({ search: () => after(500, () => ({ items: [] })) });
      const pending = started.executor.search(SAMPLE, query, options(1000, controller.signal));
      expect(statusOf(started)).toMatchObject({ active: 1, abandoned: 0 });

      controller.abort();
      expect(await pending).toMatchObject(failed('CANCELLED'));
      expect(statusOf(started)).toMatchObject({ active: 0, abandoned: 1 });

      await vi.advanceTimersByTimeAsync(500);
      expect(statusOf(started)).toMatchObject({ lifecycle: 'ready', active: 0, abandoned: 0 });
      expect(started.logger.entries).toEqual([]);
    });

    it('times out, and ignores a late error', async () => {
      const started = await start({
        search: () =>
          after(500, () => {
            throw new Error('late');
          }),
      });
      const pending = started.executor.search(SAMPLE, query, options(100));
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toMatchObject(failed('TIMEOUT'));
      await vi.advanceTimersByTimeAsync(500);
      expect(statusOf(started)?.abandoned).toBe(0);
      expect(started.logger.entries).toEqual([]);
    });

    it('leaves nothing behind when the provider cooperates', async () => {
      const started = await start({ search: (_query, call) => untilEnded(call) });
      const pending = started.executor.search(SAMPLE, query, options(100));
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toMatchObject(failed('TIMEOUT'));
      expect(statusOf(started)).toMatchObject({ active: 0, abandoned: 0 });
    });

    it('counts a provider that never returns', async () => {
      const started = await start({ search: hang });
      const pending = started.executor.search(SAMPLE, query, options(100));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toMatchObject(failed('TIMEOUT'));
      expect(statusOf(started)).toMatchObject({ active: 0, abandoned: 1 });
    });

    it.each<[string, () => unknown]>([
      ['result', () => ({ items: [] })],
      [
        'error',
        () => {
          throw new Error('x');
        },
      ],
    ])('refuses a late %s of code that never yielded', async (_what, finish) => {
      const { executor } = await start({
        search: () => {
          // Time passes, but no timer fires: what a synchronous loop looks like.
          vi.setSystemTime(Date.now() + 200);
          return finish();
        },
      });
      expect(await executor.search(SAMPLE, query, options(100))).toMatchObject(failed('TIMEOUT'));
    });

    it('notices a cancellation that happens while the provider is being called', async () => {
      const controller = new AbortController();
      const started = await start({
        search: () => {
          controller.abort();
          return hang();
        },
      });
      const settled = vi.fn();
      void started.executor
        .search(SAMPLE, query, options(1000, controller.signal))
        .then((outcome) => {
          settled(outcome);
        });
      await vi.advanceTimersByTimeAsync(5000);
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: 'CANCELLED' }) as unknown,
        }),
      );
      expect(statusOf(started)).toMatchObject({ active: 0, abandoned: 1 });
    });

    it('refuses a result whose deadline passes while it is validated', async () => {
      const { executor } = await start({
        search: () => ({
          get items() {
            vi.setSystemTime(Date.now() + 200);
            return [];
          },
        }),
      });
      expect(await executor.search(SAMPLE, query, options(100))).toMatchObject(failed('TIMEOUT'));
    });

    it('caps the time of a call', async () => {
      const seen: ProviderCall[] = [];
      const { executor } = await start({
        search: (_query, call) => {
          seen.push(call);
          return hang();
        },
      });
      const pending = executor.search(SAMPLE, query, options(Number.POSITIVE_INFINITY));
      expect(seen[0]?.deadline).toBe(Date.now() + MAX_EXECUTION_MS);
      await vi.advanceTimersByTimeAsync(MAX_EXECUTION_MS);
      expect(await pending).toMatchObject(failed('TIMEOUT'));
    });

    it('ends the signal with the call, so that nothing goes on in the background', async () => {
      const seen: AbortSignal[] = [];
      const { executor } = await start({
        search: (_query, { signal }) => {
          seen.push(signal);
          expect(signal.aborted).toBe(false);
          return { items: [] };
        },
      });
      expect(await executor.search(SAMPLE, query, options())).toMatchObject({ ok: true });
      expect(seen[0]?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('lifecycle', () => {
    it('drains one provider: refuses new calls, finishes running ones', async () => {
      const other = { id: 'other', version: '1.0.0' };
      const started = await start(
        { search: () => after(500, () => ({ items: [] })) },
        { manifest: { id: 'other' } },
      );
      const { executor } = started;
      const running = executor.search(SAMPLE, query, options());
      const drained = executor.drain('sample', 1000);

      expect(statusOf(started)?.lifecycle).toBe('draining');
      expect(await executor.search(SAMPLE, query, options())).toMatchObject(
        failed('PROVIDER_STOPPED'),
      );
      expect(await executor.health(other, options())).toMatchObject({ ok: true });

      await vi.advanceTimersByTimeAsync(500);
      expect(await running).toMatchObject({ ok: true });
      await drained;
      expect(statusOf(started)?.lifecycle).toBe('stopped');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends calls that outlast the grace period', async () => {
      const started = await start({ search: hang }, { manifest: { id: 'off' }, enabled: false });
      const { executor } = started;
      const calls = [1, 2].map(() => executor.search(SAMPLE, query, options(5000)));
      const closed = executor.close(1000);
      await vi.advanceTimersByTimeAsync(1000);
      await closed;

      for (const call of calls) expect(await call).toMatchObject(failed('PROVIDER_STOPPED'));
      expect(executor.providers()).toMatchObject([
        { lifecycle: 'stopped', active: 0, abandoned: 2 },
        { lifecycle: 'disabled' },
      ]);
    });

    it('lets a second drain shorten the first', async () => {
      const { executor } = await start({ search: hang });
      const call = executor.search(SAMPLE, query, options(5000));
      const drains = [executor.drain('sample', 4000), executor.close(100)];
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(drains);
      expect(await call).toMatchObject(failed('PROVIDER_STOPPED'));
      await executor.close(100);
    });

    it('still reports a cancellation or deadline that comes first', async () => {
      const controller = new AbortController();
      const { executor } = await start({ search: hang });
      const cancelled = executor.search(SAMPLE, query, options(5000, controller.signal));
      const expired = executor.search(SAMPLE, query, options(50));
      const drained = executor.drain('sample', 100);
      controller.abort();
      await vi.advanceTimersByTimeAsync(100);
      await drained;
      expect(await cancelled).toMatchObject(failed('CANCELLED'));
      expect(await expired).toMatchObject(failed('TIMEOUT'));
    });

    it('rejects draining an unknown provider', async () => {
      const { executor } = await start({});
      await expect(executor.drain('ghost', 0)).rejects.toMatchObject({ code: 'UNKNOWN_PROVIDER' });
    });
  });
});

class InvalidRead extends Error {
  override readonly name = 'InvalidRead';
}

describe('error codes', () => {
  it('extends those of the SDK without repeating any', () => {
    expect(new Set(EXECUTION_ERROR_CODES).size).toBe(EXECUTION_ERROR_CODES.length);
  });
});
