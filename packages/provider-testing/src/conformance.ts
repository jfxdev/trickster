import {
  artifactSchema,
  CATEGORIES,
  cursor,
  isProviderError,
  isSdkCompatible,
  providerHealthSchema,
  providerManifestSchema,
  releaseRef,
  SDK_VERSION,
  searchPageSchema,
  searchQuerySchema,
  type Artifact,
  type Category,
  type JsonObject,
  type Provider,
  type ProviderErrorCode,
  ProviderError,
  type ReleaseCandidate,
  type SearchPage,
  type SearchQuery,
  type SearchQueryInput,
} from '@trickstarr/sdk';
import { isDeepStrictEqual } from 'node:util';
import { validateConfig } from './config.js';
import { createFakeContext, type FakeContext, type FakeContextOptions } from './context.js';
import type { FixtureRoute } from './scraper.js';

export interface SearchScenario {
  readonly query: SearchQueryInput;
  readonly routes: readonly FixtureRoute[];
}

export interface ConformanceScenarios {
  readonly config?: JsonObject;
  /** A search that returns at least one release. */
  readonly search: SearchScenario;
  /** A search the source answers with no results. */
  readonly empty: SearchScenario;
  /** A search the source answers with unparseable or changed markup. */
  readonly malformed: SearchScenario;
  /** Routes needed to resolve the first release of `search`. */
  readonly resolve: { readonly routes: readonly FixtureRoute[] };
  readonly health: { readonly routes: readonly FixtureRoute[] };
  /** Every page of `search.query`. Required unless the pagination mode is `none`. */
  readonly pagination?: { readonly routes: readonly FixtureRoute[] };
}

export interface ConformanceCheck {
  readonly name: string;
  readonly run: () => Promise<void>;
}

export type CheckResult =
  | { readonly name: string; readonly status: 'passed' }
  | { readonly name: string; readonly status: 'failed'; readonly message: string };

export interface ConformanceOptions {
  /** How long a single provider call may stay pending. */
  readonly callTimeoutMs?: number;
}

export class ConformanceFailure extends Error {
  override readonly name = 'ConformanceFailure';
}

function ensure(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ConformanceFailure(message);
}

const RETRY = Object.freeze({ retryAfterMs: 60_000 });
const FOREIGN_REFERENCES = [
  'https://other.example/item/1',
  'other-provider:v1:1',
  '../../../etc/passwd',
];

/** The checks every provider must pass, independent of any test framework. */
export function providerChecks(
  provider: Provider,
  scenarios: ConformanceScenarios,
  options: ConformanceOptions = {},
): readonly ConformanceCheck[] {
  const { manifest } = provider;
  const callTimeoutMs = options.callTimeoutMs ?? 2000;

  async function settle<T>(call: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new ConformanceFailure('the provider call never settled'));
      }, callTimeoutMs);
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function expectError(
    call: () => Promise<unknown>,
    code: ProviderErrorCode,
  ): Promise<ProviderError> {
    try {
      await settle(call());
    } catch (error) {
      if (error instanceof ConformanceFailure) throw error;
      ensure(isProviderError(error), `rejected with ${String(error)} instead of a ProviderError`);
      ensure(error.code === code, `expected ${code}, got ${error.code}: ${error.message}`);
      return error;
    }
    throw new ConformanceFailure(`expected ${code}, but the call succeeded`);
  }

  function fake(
    extra: Omit<FakeContextOptions, 'manifest' | 'config'> = {},
  ): FakeContext<JsonObject> {
    return createFakeContext({
      manifest,
      ...(scenarios.config === undefined ? {} : { config: scenarios.config }),
      ...extra,
    });
  }

  const parseQuery = (input: SearchQueryInput): SearchQuery => searchQuerySchema.parse(input);

  async function search(
    query: SearchQuery,
    fakeContext: FakeContext<JsonObject>,
  ): Promise<SearchPage> {
    const result = await settle(provider.search(query, fakeContext.context));
    const parsed = searchPageSchema.safeParse(result);
    ensure(parsed.success, `invalid search page: ${parsed.error?.message ?? ''}`);
    const page = parsed.data;
    ensure(page.items.length <= query.pageSize, 'page is larger than the requested size');
    ensure(
      page.items.every((item) => item.category === query.category),
      'releases do not match the queried category',
    );
    ensure(
      new Set(page.items.map((item) => item.ref)).size === page.items.length,
      'release references repeat within a page',
    );
    if (manifest.capabilities.pagination.mode === 'none') {
      ensure(page.nextCursor === undefined, 'pagination is "none" but a cursor was returned');
    }
    return page;
  }

  async function firstRelease(): Promise<ReleaseCandidate> {
    const page = await search(
      parseQuery(scenarios.search.query),
      fake({ routes: scenarios.search.routes }),
    );
    const [first] = page.items;
    ensure(first !== undefined, 'the search scenario must return at least one release');
    return first;
  }

  // Distinct parallel requests are allowed; sending the same one twice is a private retry.
  function ensureNoRetry({ scraper }: FakeContext<JsonObject>): void {
    const sent = scraper.requests.map((request) => JSON.stringify(request));
    ensure(sent.length > 0, 'the provider made no request');
    ensure(new Set(sent).size === sent.length, 'the provider retried instead of reporting');
  }

  function checkPreserved(release: ReleaseCandidate, artifact: Artifact): void {
    ensure(artifact.category === release.category, 'resolve changed the category');
    const known = release.metadata;
    for (const field of ['name', 'description', 'bio', 'releaseDate'] as const) {
      ensure(
        known[field] === null || artifact.metadata[field] === known[field],
        `resolve discarded or changed "${field}"`,
      );
    }
    for (const [key, value] of Object.entries(known.attributes)) {
      ensure(
        isDeepStrictEqual(artifact.metadata.attributes[key], value),
        `resolve discarded or changed "attributes.${key}"`,
      );
    }
    ensure(
      release.infoHash === null || artifact.infoHash === release.infoHash,
      'resolve discarded or changed "infoHash"',
    );
  }

  const searchFailure = (code: ProviderErrorCode, hint?: typeof RETRY) => async () => {
    const failWith = new ProviderError(code, 'fixture failure', hint ? { retry: hint } : {});
    const context = fake({ failWith });
    const query = parseQuery(scenarios.search.query);
    const error = await expectError(() => provider.search(query, context.context), code);
    ensure(
      isDeepStrictEqual(error.retry, hint),
      'the retry hint from the scraper was not preserved',
    );
    ensureNoRetry(context);
  };

  const check = (name: string, run: () => Promise<void> | void): ConformanceCheck => ({
    name,
    run: async () => {
      await run();
    },
  });

  return [
    check('the manifest is valid', () => {
      const parsed = providerManifestSchema.safeParse(manifest);
      ensure(parsed.success, parsed.error?.message ?? '');
    }),
    check('the SDK range includes this SDK', () => {
      ensure(isSdkCompatible(manifest.sdk), `"${manifest.sdk}" excludes SDK ${SDK_VERSION}`);
    }),
    check('the configuration matches the schema', () => {
      const result = validateConfig(manifest.configSchema, scenarios.config ?? {});
      ensure(result.ok, result.ok ? '' : result.issues.join('; '));
    }),
    check('search returns a valid page', async () => {
      await firstRelease();
    }),
    check('a repeated search returns the same references', async () => {
      const query = parseQuery(scenarios.search.query);
      const { routes } = scenarios.search;
      const refs = async () => (await search(query, fake({ routes }))).items.map(({ ref }) => ref);
      // Clients recognize a release by what the server derives from its reference.
      ensure(
        isDeepStrictEqual(await refs(), await refs()),
        'the source answered the same, but the references differ',
      );
    }),
    check('an empty result is an empty page', async () => {
      const page = await search(
        parseQuery(scenarios.empty.query),
        fake({ routes: scenarios.empty.routes }),
      );
      ensure(page.items.length === 0, 'expected no releases');
      ensure(page.nextCursor === undefined, 'an empty result must not continue');
    }),
    check('a malformed response is PARSE_FAILED', async () => {
      const query = parseQuery(scenarios.malformed.query);
      const context = fake({ routes: scenarios.malformed.routes });
      await expectError(() => provider.search(query, context.context), 'PARSE_FAILED');
    }),
    check('resolve returns an artifact that keeps known metadata', async () => {
      const release = await firstRelease();
      const context = fake({ routes: scenarios.resolve.routes });
      const result = await settle(provider.resolve(release.ref, context.context));
      const parsed = artifactSchema.safeParse(result);
      ensure(parsed.success, `invalid artifact: ${parsed.error?.message ?? ''}`);
      const { expiresAt } = parsed.data;
      ensure(expiresAt === null || expiresAt > context.clock.now(), 'the artifact is expired');
      checkPreserved(release, parsed.data);
    }),
    check('health returns a valid result', async () => {
      const context = fake({ routes: scenarios.health.routes });
      const result = await settle(provider.health(context.context));
      const parsed = providerHealthSchema.safeParse(result);
      ensure(parsed.success, `invalid health: ${parsed.error?.message ?? ''}`);
    }),
    check('a cancelled search makes no request', async () => {
      const context = fake({ signal: AbortSignal.abort() });
      const query = parseQuery(scenarios.search.query);
      await expectError(() => provider.search(query, context.context), 'CANCELLED');
      ensure(context.scraper.requests.length === 0, 'a request was made after cancellation');
    }),
    check('a search can be cancelled while a request is pending', async () => {
      const controller = new AbortController();
      const context = fake({ signal: controller.signal, hang: true });
      const query = parseQuery(scenarios.search.query);
      await expectError(() => {
        const call = provider.search(query, context.context);
        void Promise.race([context.scraper.firstRequest, call.catch(() => undefined)]).then(() => {
          controller.abort();
        });
        return call;
      }, 'CANCELLED');
    }),
    check('a cancelled resolve makes no request', async () => {
      const release = await firstRelease();
      const context = fake({ signal: AbortSignal.abort() });
      await expectError(() => provider.resolve(release.ref, context.context), 'CANCELLED');
      ensure(context.scraper.requests.length === 0, 'a request was made after cancellation');
    }),
    check('an elapsed deadline is TIMEOUT', async () => {
      const context = fake({ timeoutMs: 0 });
      const query = parseQuery(scenarios.search.query);
      await expectError(() => provider.search(query, context.context), 'TIMEOUT');
      ensure(context.scraper.requests.length === 0, 'a request was made after the deadline');
    }),
    check('search reports RATE_LIMITED with its retry hint', searchFailure('RATE_LIMITED', RETRY)),
    check('search reports CHALLENGE_REQUIRED', searchFailure('CHALLENGE_REQUIRED')),
    check('search reports ACCESS_DENIED', searchFailure('ACCESS_DENIED')),
    check('resolve reports CHALLENGE_REQUIRED', async () => {
      const release = await firstRelease();
      const failWith = new ProviderError('CHALLENGE_REQUIRED', 'fixture failure');
      const context = fake({ failWith });
      await expectError(() => provider.resolve(release.ref, context.context), 'CHALLENGE_REQUIRED');
      ensureNoRetry(context);
    }),
    check('undeclared categories are UNSUPPORTED_CAPABILITY', async () => {
      const undeclared = CATEGORIES.filter(
        (category: Category) => !manifest.categories.includes(category),
      );
      for (const category of undeclared) {
        const context = fake();
        const query = parseQuery({ category, title: 'anything' });
        await expectError(() => provider.search(query, context.context), 'UNSUPPORTED_CAPABILITY');
        ensure(context.scraper.requests.length === 0, 'a request was made for the category');
      }
    }),
    check('foreign references are rejected without requests', async () => {
      for (const reference of FOREIGN_REFERENCES) {
        const context = fake();
        await expectError(
          () => provider.resolve(releaseRef(reference), context.context),
          'INVALID_REFERENCE',
        );
        ensure(context.scraper.requests.length === 0, `a request was made for "${reference}"`);
      }
    }),
    check('a foreign cursor is INVALID_CURSOR', async () => {
      const context = fake();
      const query = parseQuery({
        ...scenarios.search.query,
        cursor: cursor('https://other.example/page/2'),
      });
      await expectError(() => provider.search(query, context.context), 'INVALID_CURSOR');
      ensure(context.scraper.requests.length === 0, 'a request was made for a foreign cursor');
    }),
    check('pagination ends without repeating', async () => {
      if (manifest.capabilities.pagination.mode === 'none') return;
      ensure(scenarios.pagination !== undefined, 'a pagination scenario is required');
      const cursors = new Set<string>();
      const references = new Set<string>();
      let next: SearchQueryInput['cursor'] = null;
      do {
        const query = parseQuery({ ...scenarios.search.query, cursor: next });
        const page: SearchPage = await search(query, fake({ routes: scenarios.pagination.routes }));
        for (const item of page.items) {
          ensure(!references.has(item.ref), 'a release repeats across pages');
          references.add(item.ref);
        }
        next = page.nextCursor ?? null;
        if (next !== null) {
          ensure(!cursors.has(next), 'a cursor repeats');
          cursors.add(next);
          ensure(cursors.size <= 20, 'the pagination scenario does not end');
        }
      } while (next !== null);
    }),
  ];
}

export async function runProviderChecks(
  provider: Provider,
  scenarios: ConformanceScenarios,
  options: ConformanceOptions = {},
): Promise<readonly CheckResult[]> {
  const results: CheckResult[] = [];
  for (const { name, run } of providerChecks(provider, scenarios, options)) {
    try {
      await run();
      results.push({ name, status: 'passed' });
    } catch (error) {
      results.push({ name, status: 'failed', message: (error as Error).message });
    }
  }
  return results;
}

export interface TestApi {
  describe(name: string, body: () => void): void;
  it(name: string, body: () => Promise<void>): void;
}

/** Registers one test per check, for example with Vitest's `{ describe, it }`. */
export function describeProviderConformance(
  api: TestApi,
  provider: Provider,
  scenarios: ConformanceScenarios,
): void {
  api.describe(`provider conformance: ${provider.manifest.id}`, () => {
    for (const { name, run } of providerChecks(provider, scenarios)) api.it(name, run);
  });
}
