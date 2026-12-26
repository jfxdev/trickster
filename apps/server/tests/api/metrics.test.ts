import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchResponseDto } from '../../src/contract.js';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { SAMPLE_HOST } from '../../../../tests/support/sample-provider.js';
import { basic, createApiHarness, KEY } from '../support/api.js';
import { reply, startFixtureNetwork } from '../support/fixture-network.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const search = (title: string) => ({ query: { category: 'movie', title } });
/** What an application sends, and nobody else may read. */
const TITLE = 'Unmistakable Title';

type Server = Awaited<ReturnType<typeof start>>;
const scrape = async ({ get }: Server) => (await get('/metrics')).body.split('\n');

describe('GET /metrics', () => {
  it('takes the API key as a header or a bearer token, and nothing else', async () => {
    const { get } = await start();
    const response = await get('/metrics');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect((await get('/metrics', bearer(API_KEY))).statusCode).toBe(200);
    for (const headers of [{}, basic(), bearer(PASSWORD), { 'x-api-key': PASSWORD }]) {
      const refused = await get('/metrics', headers);
      expect(refused.statusCode).toBe(401);
      expect(refused.body).not.toContain('trickstarr_');
    }
    expect((await get(`/metrics?apikey=${API_KEY}`, {})).statusCode).toBe(401);
    // A bearer token opens nothing else.
    expect((await get('/api/v1/providers', bearer(API_KEY))).statusCode).toBe(401);
  });

  it('counts wrong keys together with those of the API, but not the password of the documentation', async () => {
    const { get } = await start();
    for (let attempt = 0; attempt < 15; attempt += 1) await get('/metrics', basic());
    expect((await get('/metrics')).statusCode).toBe(200);
    for (let attempt = 0; attempt < 10; attempt += 1) await get('/metrics', bearer('wrong'));
    expect((await get('/api/v1/providers')).statusCode).toBe(429);
  });

  it('counts searches, calls, the cache and resolutions without saying what was asked', async () => {
    const server = await start({
      sources: [
        { id: 'good', find: () => ({ items: [fakeRelease('private-reference')] }) },
        {
          id: 'bad',
          find: () => {
            throw new Error('private failure');
          },
        },
        { id: 'off', enabled: false },
      ],
    });
    const { get, post, logs } = server;
    const found = (await post('/api/v1/search', search(TITLE))).json<SearchResponseDto>();
    await post('/api/v1/search', search(TITLE));
    const id = found.items[0]?.id ?? '';
    expect((await post(`/api/v1/releases/${id}/resolve`)).statusCode).toBe(200);
    await post('/api/v1/releases/private-id/resolve');
    await get('/private-path?q=private-query');

    const lines = await scrape(server);
    for (const line of [
      'trickstarr_ready 1',
      'trickstarr_searches_total{page="first",outcome="partial"} 2',
      'trickstarr_search_results_total 2',
      'trickstarr_provider_calls_total{provider="good",operation="search",outcome="ok"} 1',
      'trickstarr_provider_calls_total{provider="good",operation="resolve",outcome="ok"} 1',
      'trickstarr_cache_requests_total{provider="good",operation="search",outcome="miss"} 1',
      'trickstarr_cache_requests_total{provider="good",operation="search",outcome="hit"} 1',
      'trickstarr_resolutions_total{outcome="INVALID_REFERENCE"} 1',
      'trickstarr_http_requests_total{method="POST",route="/api/v1/search",status="200"} 2',
      'trickstarr_http_requests_total{method="any",route="unmatched",status="404"} 1',
      'trickstarr_source_health{provider="good",health="healthy"} 1',
      'trickstarr_source_health{provider="off",health="disabled"} 1',
      'trickstarr_provider_calls_running{provider="good",state="active"} 0',
      'trickstarr_slots_used{queue="providers",slot="call"} 0',
      'trickstarr_queue_length{queue="providers"} 0',
      'trickstarr_cache_evictions_total{cache="search"} 0',
    ]) {
      expect(lines).toContain(line);
    }
    expect(lines.some((line) => /^process_resident_memory_bytes [1-9]/.test(line))).toBe(true);
    expect(
      lines.some((line) => /^trickstarr_cache_entries\{cache="search"\} [1-9]/.test(line)),
    ).toBe(true);

    const secrets = ['private', TITLE, id, API_KEY, PASSWORD];
    for (const secret of secrets) expect(lines.join('\n')).not.toContain(secret);
    for (const secret of secrets) expect(logs.text()).not.toContain(secret);
  });

  it('gives every series once, and no more of them for more requests', async () => {
    const server = await start({ sources: [{ id: 'sample' }] });
    const use = async (part: string) => {
      await server.get(`/nothing/${part}`);
      await server.post('/api/v1/search', search(`Title ${part}`));
      await server.post(`/api/v1/releases/${part}/resolve`);
    };
    const names = async () =>
      (await scrape(server)).map((line) => (line.startsWith('#') ? line : line.split(' ')[0]));
    await use('first');
    await scrape(server);
    const before = await names();
    for (let index = 0; index < 20; index += 1) await use(String(index));
    const after = (await names()).filter((name) => name !== '');
    // Those of the cache appear with their first use.
    expect(after.length).toBeLessThanOrEqual(before.length);
    expect(new Set(after).size).toBe(after.length);
  });

  it('answers when the limits of the API are reached, and counts what they refused', async () => {
    const server = await start({ settings: { api: { requestsPerMinute: 1 } } });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      statuses.push((await server.get('/api/v1/providers')).statusCode);
    }
    expect(statuses).toEqual([200, 429, 429]);
    await server.get('/api/v1/providers', { 'x-api-key': 'wrong' });
    await server.get('/docs', basic('wrong'));
    const lines = await scrape(server);
    expect(lines).toContain('trickstarr_http_requests_refused_total{reason="rate"} 2');
    expect(lines).toContain('trickstarr_wrong_credentials_total{credential="api-key"} 1');
    expect(lines).toContain('trickstarr_wrong_credentials_total{credential="password"} 1');
  });

  it('shows a source that refuses, its cooldown and the calls held back', async () => {
    const network = await startFixtureNetwork();
    try {
      let status = 503;
      network.routes.set(`${SAMPLE_HOST}/fixture`, (request, response) => {
        const headers = { 'retry-after': status === 429 ? '60' : '0' };
        reply(status, '', headers)(request, response);
        status = 429;
      });
      const server = await start({
        network: network.overrides,
        settings: { scraper: { maxRetries: 1 } },
        sources: [
          {
            id: 'sample',
            find: async (_query, { scraper }) => {
              await scraper.fetch({ host: SAMPLE_HOST, path: '/fixture' });
              return { items: [] };
            },
          },
        ],
      });
      await server.post('/api/v1/search', search('One'));
      await server.post('/api/v1/search', search('Two'));
      const lines = await scrape(server);
      for (const line of [
        'trickstarr_source_retries_total{provider="sample"} 1',
        'trickstarr_source_calls_total{provider="sample",outcome="rate-limited"} 1',
        'trickstarr_source_calls_refused_total{provider="sample",reason="suspended"} 1',
        'trickstarr_source_health{provider="sample",health="rate-limited"} 1',
        'trickstarr_source_health{provider="sample",health="healthy"} 0',
        'trickstarr_source_breaker{provider="sample",state="open"} 1',
        'trickstarr_wait_seconds_count{for="source-slot"} 1',
        'trickstarr_wait_seconds_count{for="rate-limit"} 2',
        'trickstarr_slots_limit{queue="sources",slot="browser"} 2',
      ]) {
        expect(lines).toContain(line);
      }
      const cooldown = lines.find((line) => line.startsWith('trickstarr_source_cooldown_seconds{'));
      expect(Number(cooldown?.split(' ')[1])).toBeGreaterThan(50);
      // The service is as ready as before.
      expect(lines).toContain('trickstarr_ready 1');
      expect((await server.get('/readyz')).statusCode).toBe(200);
    } finally {
      await stop();
      await network.close();
    }
  });
});

describe('correlation', () => {
  it('names the request in everything that is logged because of it, over a real connection', async () => {
    const { application, logs } = await start({
      sources: [
        {
          id: 'sample',
          find: async ({ title }, { logger }) => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            logger.info('looked', { number: title });
            return { items: [] };
          },
        },
      ],
    });
    const address = await application.start();
    const titles = ['One', 'Two', 'Three'];
    await Promise.all(
      titles.map((title) =>
        fetch(new URL('/api/v1/search', address), {
          method: 'POST',
          headers: { ...KEY, 'content-type': 'application/json' },
          body: JSON.stringify(search(title)),
        }).then((response) => response.text()),
      ),
    );
    const entries = () => logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const named = (message: string) =>
      entries()
        .filter(({ msg }) => msg === message)
        .map(({ requestId }) => requestId);
    await vi.waitFor(() => {
      expect(named('request completed')).toHaveLength(3);
    });
    const looked = named('looked');
    expect(new Set(looked).size).toBe(3);
    expect(looked).not.toContain(undefined);
    expect([...looked].sort()).toEqual([...named('request completed')].sort());
  });
});
