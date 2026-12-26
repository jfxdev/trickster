import type { JsonObject, ProviderContext, ProviderManifest, ScopedCache } from '@trickstarr/sdk';
import { validateConfig } from './config.js';
import {
  createFakeCache,
  createFakeClock,
  createFakeLogger,
  type FakeClock,
  type FakeLogger,
} from './fakes.js';
import { createFixtureScraper, type FixtureRoute, type FixtureScraper } from './scraper.js';
import type { ProviderError } from '@trickstarr/sdk';

export interface FakeContextOptions {
  readonly manifest: ProviderManifest;
  readonly config?: JsonObject;
  readonly routes?: readonly FixtureRoute[];
  readonly signal?: AbortSignal;
  readonly clock?: FakeClock;
  readonly cache?: ScopedCache;
  /** Milliseconds from now; zero or less means the deadline has already passed. */
  readonly timeoutMs?: number;
  readonly failWith?: ProviderError;
  readonly hang?: boolean;
}

export interface FakeContext<C extends JsonObject> {
  readonly context: ProviderContext<C>;
  readonly scraper: FixtureScraper;
  readonly logger: FakeLogger;
  readonly clock: FakeClock;
}

export function createFakeContext<C extends JsonObject = JsonObject>(
  options: FakeContextOptions,
): FakeContext<C> {
  const config = validateConfig(options.manifest.configSchema, options.config ?? {});
  if (!config.ok) throw new Error(`Invalid test configuration: ${config.issues.join('; ')}`);

  const clock = options.clock ?? createFakeClock();
  const signal = options.signal ?? new AbortController().signal;
  const deadline = clock.now() + (options.timeoutMs ?? 30_000);
  const logger = createFakeLogger();
  const scraper = createFixtureScraper({
    manifest: options.manifest,
    signal,
    clock,
    deadline,
    ...(options.routes === undefined ? {} : { routes: options.routes }),
    ...(options.failWith === undefined ? {} : { failWith: options.failWith }),
    ...(options.hang === undefined ? {} : { hang: options.hang }),
  });
  const context: ProviderContext<C> = Object.freeze({
    config: config.value as C,
    scraper,
    logger,
    clock,
    cache: options.cache ?? createFakeCache(clock),
    signal,
    deadline,
  });
  return { context, scraper, logger, clock };
}
