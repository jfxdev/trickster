import {
  createFakeCache,
  createFakeLogger,
  createFixtureScraper,
} from '@trickstarr/provider-testing';
import {
  defineProvider,
  ProviderError,
  searchQuerySchema,
  type Provider,
  type ProviderContext,
  type ScopedScraper,
} from '@trickstarr/sdk';
import {
  ajvConfigValidator,
  createInProcessExecutor,
  registerProviders,
  staticProviderLoader,
  type ScraperFactory,
} from '@trickstarr/server';
import { describe, expect, it, vi } from 'vitest';
import { systemClock } from '../../src/infrastructure/system-clock.js';
import {
  SAMPLE_HOST,
  sampleManifest,
  sampleProvider,
} from '../../../../tests/support/sample-provider.js';

const query = searchQuerySchema.parse({ category: 'movie', title: 'reel' });
const options = () => ({ signal: new AbortController().signal, timeoutMs: 1000 });

async function start(provider: Provider, scrapers: ScraperFactory, config = {}) {
  const loggers = vi.fn(() => createFakeLogger());
  const cache = createFakeCache(systemClock);
  const registration = await registerProviders({
    loader: staticProviderLoader([provider]),
    settings: { [provider.manifest.id]: { enabled: true, config } },
    validator: ajvConfigValidator,
    logger: createFakeLogger(),
  });
  const caches = { create: vi.fn(() => cache) };
  const executor = createInProcessExecutor({
    registration,
    contexts: { clock: systemClock, logger: loggers, scrapers, caches },
  });
  return { executor, loggers, cache, caches };
}

describe('in-process execution', () => {
  it('hands the provider a context of its own', async () => {
    const manifest = sampleManifest({
      configSchema: { type: 'object', properties: { limit: { type: 'number', default: 5 } } },
    });
    const contexts: ProviderContext[] = [];
    const create = vi.fn<ScraperFactory['create']>((declared, { signal }) =>
      createFixtureScraper({ manifest: declared, signal }),
    );
    const provider = sampleProvider({
      manifest,
      health: (context) => {
        contexts.push(context);
        return Promise.resolve({ status: 'healthy', checkedAt: context.clock.now() });
      },
    });
    const { executor, loggers, cache, caches } = await start(provider, { create });
    await executor.health(manifest, options());
    await executor.health(manifest, options());

    const [context, next] = contexts;
    expect(context).toMatchObject({ config: { limit: 5 }, clock: systemClock });
    expect(context?.cache).toBe(cache);
    expect(Object.isFrozen(context)).toBe(true);
    expect(next?.signal).not.toBe(context?.signal);
    expect(loggers).toHaveBeenCalledWith('sample');
    expect(caches.create).toHaveBeenCalledWith(manifest);
    // The scraper is bound to the same signal and deadline as the call itself.
    expect(create).toHaveBeenNthCalledWith(1, manifest, {
      signal: context?.signal,
      deadline: context?.deadline,
    });
  });

  it('keeps the methods of a provider bound to it', async () => {
    class Stateful implements Provider {
      readonly manifest = sampleManifest();
      readonly status = 'degraded';
      search = () => Promise.resolve({ items: [] });
      resolve = () => Promise.reject(new ProviderError('NOT_FOUND', 'x'));
      health(context: ProviderContext) {
        return Promise.resolve({ status: this.status, checkedAt: context.clock.now() } as const);
      }
    }
    const provider = new Stateful();
    const { executor } = await start(provider, { create: () => ({}) as ScopedScraper });
    expect(await executor.health(provider.manifest, options())).toMatchObject({
      value: { status: 'degraded' },
    });
  });

  it('survives requests that a provider has left behind', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const torn: string[] = [];
      const scrapers: ScraperFactory = {
        create: (_manifest, { signal }) => {
          const request = ({ path }: { path: string }) =>
            path === '/first'
              ? Promise.reject(new ProviderError('UNAVAILABLE', 'x'))
              : new Promise<never>((_resolve, reject) => {
                  signal.addEventListener('abort', () => {
                    torn.push(path);
                    reject(new ProviderError('CANCELLED', 'x'));
                  });
                });
          return { fetch: request, render: request };
        },
      };
      const provider = defineProvider({
        ...sampleProvider(),
        search: async (_query, { scraper }) => {
          const host = SAMPLE_HOST;
          const first = scraper.fetch({ host, path: '/first' });
          const second = scraper.fetch({ host, path: '/second' });
          const third = scraper.render({ host, path: '/third' });
          // Fails here, so nobody ever waits for the others.
          await first;
          await second;
          await third;
          return { items: [] };
        },
      });
      const { executor } = await start(provider, scrapers);
      expect(await executor.search(provider.manifest, query, options())).toMatchObject({
        error: { code: 'UNAVAILABLE' },
      });
      expect(torn).toEqual(['/second', '/third']);
      // Node reports unhandled rejections once the microtasks are done.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reports a context that cannot be built, without rejecting', async () => {
    const { executor } = await start(sampleProvider(), {
      create: () => {
        throw new Error('no scraper');
      },
    });
    expect(await executor.search(sampleManifest(), query, options())).toMatchObject({
      error: { code: 'INTERNAL' },
    });
  });
});
