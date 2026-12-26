import {
  describeProviderConformance,
  runProviderChecks,
  type ConformanceScenarios,
} from '@trickstarr/provider-testing';
import {
  cursor,
  ProviderError,
  releaseRef,
  type Artifact,
  type Provider,
  type SearchPage,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import {
  SAMPLE_HOST,
  sampleManifest,
  sampleProvider,
  sampleScenarios,
} from '../../../tests/support/sample-provider.js';

describeProviderConformance({ describe, it }, sampleProvider(), sampleScenarios);

const good = sampleProvider();
const request = { host: SAMPLE_HOST, path: '/search' };

async function failures(provider: Provider, scenarios: ConformanceScenarios = sampleScenarios) {
  const results = await runProviderChecks(provider, scenarios, { callTimeoutMs: 100 });
  return results.flatMap((result) =>
    result.status === 'failed' ? [`${result.name}: ${result.message}`] : [],
  );
}

const mapPage =
  (change: (page: SearchPage) => unknown): Provider['search'] =>
  async (query, context) =>
    change(await good.search(query, context)) as SearchPage;

const mapArtifact =
  (change: (artifact: Artifact) => unknown): Provider['resolve'] =>
  async (ref, context) =>
    change(await good.resolve(ref, context)) as Artifact;

describe('the conformance kit detects violations', () => {
  it('passes the unbroken sample', async () => {
    await expect(failures(good)).resolves.toEqual([]);
  });

  it.each<[string, (page: SearchPage) => unknown, string]>([
    ['an invalid page', () => ({ items: 'none' }), 'invalid search page'],
    [
      'the wrong category',
      (p) => ({ items: p.items.map((i) => ({ ...i, category: 'game' })) }),
      'do not match',
    ],
    ['repeated references', (p) => ({ items: [...p.items, ...p.items] }), 'repeat within a page'],
    [
      'a cursor without pagination',
      (p) => ({ ...p, nextCursor: cursor('a') }),
      'pagination is "none"',
    ],
  ])('flags %s', async (_name, change, message) => {
    const found = await failures(sampleProvider({ search: mapPage(change) }));
    expect(found.join('\n')).toContain(message);
  });

  it('flags references that differ although the source answers the same', async () => {
    let count = 0;
    const search = mapPage((page) => ({
      items: page.items.map((item) => ({ ...item, ref: `sample:${String((count += 1))}` })),
    }));
    await expect(failures(sampleProvider({ search }))).resolves.toEqual([
      'a repeated search returns the same references: the source answered the same, but the references differ',
    ]);
  });

  it('flags swallowed errors and ignored cancellation', async () => {
    const search: Provider['search'] = async (query, context) => {
      try {
        return await good.search(query, context);
      } catch {
        return { items: [] };
      }
    };
    const found = (await failures(sampleProvider({ search }))).join('\n');
    for (const name of [
      'a malformed response',
      'a cancelled search',
      'cancelled while a request is pending',
      'an elapsed deadline',
      'RATE_LIMITED',
      'CHALLENGE_REQUIRED',
      'ACCESS_DENIED',
      'UNSUPPORTED_CAPABILITY',
      'INVALID_CURSOR',
    ]) {
      expect(found).toContain(name);
    }
  });

  it('flags private retries', async () => {
    const search: Provider['search'] = async (query, context) => {
      await context.scraper.fetch(request).catch(() => undefined);
      return good.search(query, context);
    };
    const found = await failures(sampleProvider({ search }));
    expect(found.join('\n')).toContain('retried instead of reporting');
  });

  it('allows distinct parallel requests', async () => {
    const search: Provider['search'] = async (query, context) => {
      const [page] = await Promise.all([
        good.search(query, context),
        context.scraper.fetch({ ...request, path: '/extra' }),
      ]);
      return page;
    };
    const found = await failures(sampleProvider({ search }));
    expect(found.join('\n')).not.toContain('retried');
  });

  it('flags untyped errors', async () => {
    const resolve = () => Promise.reject(new TypeError('boom'));
    const found = await failures(sampleProvider({ resolve }));
    expect(found.join('\n')).toContain('instead of a ProviderError');
  });

  it('flags the wrong code and a lost retry hint', async () => {
    const search: Provider['search'] = () =>
      Promise.reject(new ProviderError('RATE_LIMITED', 'always'));
    const found = (await failures(sampleProvider({ search }))).join('\n');
    expect(found).toContain('expected PARSE_FAILED, got RATE_LIMITED');
    expect(found).toContain('retry hint');
  });

  it('flags calls that never settle', async () => {
    const health = () => new Promise<never>(() => undefined);
    const found = await failures(sampleProvider({ health }));
    expect(found).toEqual(['health returns a valid result: the provider call never settled']);
  });

  it.each<[string, (artifact: Artifact) => unknown, string]>([
    ['an invalid artifact', (a) => ({ ...a, type: 'url' }), 'invalid artifact'],
    ['an expired artifact', (a) => ({ ...a, expiresAt: 1 }), 'expired'],
    ['a changed category', (a) => ({ ...a, category: 'game' }), 'changed the category'],
    [
      'lost metadata',
      (a) => ({ ...a, metadata: { ...a.metadata, description: null } }),
      '"description"',
    ],
    [
      'lost attributes',
      (a) => ({ ...a, metadata: { ...a.metadata, attributes: {} } }),
      '"attributes.edition"',
    ],
    ['a lost infohash', (a) => ({ ...a, infoHash: null }), '"infoHash"'],
  ])('flags %s from resolve', async (_name, change, message) => {
    const found = await failures(sampleProvider({ resolve: mapArtifact(change) }));
    expect(found.join('\n')).toContain(message);
  });

  it('flags acceptance of foreign references', async () => {
    const resolve: Provider['resolve'] = (_ref, context) =>
      good.resolve(releaseRef('sample:0'), context);
    const found = await failures(sampleProvider({ resolve }));
    expect(found.join('\n')).toContain('foreign references');
  });

  it('flags an incompatible SDK range and invalid manifest', async () => {
    const manifest = { ...sampleManifest(), sdk: '^9.0.0', id: 'Bad ID' };
    const found = (await failures({ ...good, manifest })).join('\n');
    expect(found).toContain('the manifest is valid');
    expect(found).toContain('excludes SDK');
  });

  describe('pagination', () => {
    const manifest = sampleManifest({
      capabilities: {
        transports: ['http'],
        pagination: { mode: 'cursor', maxPageSize: 10 },
        searchFields: [],
      },
    });
    const paged = (next: (current: string | null) => string | undefined): Provider => ({
      ...good,
      manifest,
      search: async (query, context) => {
        if (query.cursor !== null && !query.cursor.startsWith('p')) {
          throw new ProviderError('INVALID_CURSOR', 'foreign');
        }
        const page = await good.search({ ...query, cursor: null }, context);
        const following = next(query.cursor);
        const suffix = query.cursor ?? 'p0';
        return {
          items: page.items.map((item) => ({
            ...item,
            ref: releaseRef(`sample:${suffix.slice(1)}`),
          })),
          ...(following === undefined ? {} : { nextCursor: cursor(following) }),
        };
      },
    });
    const scenarios = {
      ...sampleScenarios,
      pagination: { routes: sampleScenarios.search.routes },
    };

    it('passes a finite sequence', async () => {
      const provider = paged((current) => (current === null ? 'p1' : undefined));
      const found = await failures(provider, scenarios);
      expect(found.filter((failure) => failure.startsWith('pagination'))).toEqual([]);
    });

    it.each<[string, (current: string | null) => string, string]>([
      ['a repeated cursor', () => 'p1', 'repeats'],
      [
        'endless pages',
        (current) => `p${String(Number(current?.slice(1) ?? 0) + 1)}`,
        'does not end',
      ],
    ])('flags %s', async (_name, next, message) => {
      const found = await failures(paged(next), scenarios);
      expect(found.join('\n')).toContain(message);
    });

    it('requires a scenario when the provider paginates', async () => {
      const found = await failures(paged(() => undefined));
      expect(found.join('\n')).toContain('a pagination scenario is required');
    });
  });
});
