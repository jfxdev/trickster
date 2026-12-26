/** Rate limits, cooldowns, full queues, cancellation, and providers that never return. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildPlugin } from '../plugins.mjs';
import { until } from '../world.mjs';

const IDS = ['paced', 'limited', 'challenged', 'broken', 'stuck', 'hanging', 'shared', 'busy'];
const PER_SECOND = 4;

export default async function load({ world, check, project }) {
  const plugins = IDS.map((id) => buildPlugin(project, { id }));
  const limits = {
    scraper: { requestsPerSecond: PER_SECOND, burst: 2, maxRetries: 0 },
    search: { providerTimeoutMs: 4000 },
  };
  world.configure({ settings: world.manual(plugins, limits) });
  await world.start();

  const report = async (id, title) => {
    const { status, json, text } = await world.search(title, { providers: [id] });
    assert.equal(status, 200, text);
    const [{ error }] = json.providers;
    return { items: json.items.length, code: error?.code, retryAfterMs: error?.retryAfterMs };
  };
  const searches = async () =>
    (await world.seen.source()).filter(
      ({ path, kind }) => path === '/search' && kind === 'request',
    );
  const metric = async (name) => {
    const { text } = await world.request('/metrics', { headers: world.key() });
    const line = text.split('\n').find((one) => one.startsWith(name));
    return line === undefined ? undefined : Number(line.split(' ').at(-1));
  };
  const healthOf = async (id) => {
    const { json } = await world.request('/api/v1/providers', { headers: world.key() });
    return json.providers.find((provider) => provider.id === id);
  };

  await check('requests to a source are paced, whatever the clients do', async () => {
    await world.seen.source();
    await Promise.all(Array.from({ length: 8 }, (_, n) => report('paced', `paper ${n}`)));
    const times = (await searches()).map(({ at }) => at).sort((a, b) => a - b);
    assert.equal(times.length, 8);
    // Two at once at most, then one after the other. The clocks of both containers are the same.
    const lasted = times.at(-1) - times[0];
    assert.ok(lasted >= ((8 - 2) / PER_SECOND) * 1000 * 0.95, `8 requests in ${lasted} ms`);
    return { requests: 8, ms: lasted };
  });
  await check('identical searches at once are one request, and later ones none', async () => {
    await world.seen.source();
    const same = () => report('shared', 'slow');
    await Promise.all(Array.from({ length: 6 }, same));
    await same();
    assert.equal((await searches()).length, 1);
  });

  await check('429 stops requests for as long as the source says', async () => {
    const first = await report('limited', 'limited');
    assert.equal(first.code, 'RATE_LIMITED');
    assert.ok(first.retryAfterMs > 2000 && first.retryAfterMs <= 3000, `${first.retryAfterMs} ms`);
    await world.seen.source();
    assert.equal((await report('limited', 'paper')).code, 'RATE_LIMITED');
    assert.equal((await searches()).length, 0, 'it was asked during the cooldown');
    await sleep(3100);
    assert.equal((await report('limited', 'paper')).items, 20);
  });
  await check(
    'a challenge blocks the source until an operator looks, and is not solved',
    async () => {
      const first = await report('challenged', 'challenge');
      assert.equal(first.code, 'CHALLENGE_REQUIRED');
      const { health, retryAfterMs } = await healthOf('challenged');
      assert.equal(health, 'blocked');
      assert.ok(retryAfterMs > 14 * 60_000, `${retryAfterMs} ms`);
      await world.seen.source();
      assert.equal((await report('challenged', 'paper')).code, 'CHALLENGE_REQUIRED');
      assert.equal((await searches()).length, 0);
      assert.equal((await healthOf('challenged')).health, 'blocked');
      assert.equal((await world.request('/readyz')).status, 200);
      const { status, text } = await world.admin('POST', '/diagnostics/challenged', {
        json: { action: 'reset' },
      });
      assert.equal(status, 200, text);
      return { retryAfterMs };
    },
  );
  await check(
    'a source that keeps failing gets no more requests, then a single probe',
    async () => {
      await world.seen.source();
      let failures = 0;
      let last;
      for (; failures < 10; failures += 1) {
        last = await report('broken', `broken ${failures}`);
        if ((await searches()).length === 0) break;
      }
      assert.equal(failures, 5);
      assert.ok(last.retryAfterMs > 20_000, JSON.stringify(last));
      // The rest of the group goes on meanwhile; the probe is checked at its end.
      return { failures, retryAfterMs: last.retryAfterMs };
    },
  );
  const suspendedAt = performance.now();

  await check('an answer that never comes ends in time, and so does the connection', async () => {
    await world.seen.source();
    const started = performance.now();
    assert.equal((await report('hanging', 'hang')).code, 'TIMEOUT');
    const ms = Math.round(performance.now() - started);
    assert.ok(ms < 5000, `${ms} ms`);
    await until('the end of the connection', async () =>
      (await world.seen.source()).some(({ kind }) => kind === 'aborted'),
    );
    return { ms };
  });
  await check('a client that leaves takes its search along', async () => {
    await world.seen.source();
    const abort = new AbortController();
    const search = world.search('hang on', { providers: ['hanging'], signal: abort.signal });
    const left = assert.rejects(search);
    await until('the request', async () => (await searches()).length > 0);
    const at = Date.now();
    abort.abort();
    await left;
    const event = await until('the end of the connection', async () =>
      (await world.seen.source()).find(({ kind }) => kind === 'aborted'),
    );
    assert.ok(event.at - at < 500, `after ${event.at - at} ms`);
    return { ms: event.at - at };
  });

  await check(
    'a provider that ignores cancellation gets four calls, and others are not affected',
    async () => {
      const outcomes = [];
      for (let turn = 0; turn < 2; turn += 1) {
        const pair = [0, 1].map((n) => report('stuck', `stuck ${turn} ${n}`));
        outcomes.push(...(await Promise.all(pair)).map(({ code }) => code));
      }
      assert.deepEqual(outcomes, Array(4).fill('TIMEOUT'));
      const started = performance.now();
      const refused = await report('stuck', 'stuck again');
      const ms = Math.round(performance.now() - started);
      assert.ok(refused.code !== undefined && ms < 500, `${refused.code} after ${ms} ms`);
      const name = 'trickstarr_provider_calls_running{provider="stuck",state="abandoned"}';
      assert.equal(await metric(name), 4);
      assert.equal((await report('paced', 'paper beside it')).items, 20);
      return { refused: refused.code };
    },
  );

  await check('more searches than fit are refused with a time to come back', async () => {
    const answers = await Promise.all(
      Array.from({ length: 40 }, (_, n) => world.search(`slow ${n}`, { providers: ['busy'] })),
    );
    const refused = answers.filter(({ status }) => status === 503);
    assert.ok(refused.length >= 20, `${refused.length} refused`);
    for (const { headers, json } of refused) {
      assert.ok(Number(headers['retry-after']) > 0);
      assert.match(json.error.code, /OVERLOADED|TOO_MANY/);
    }
    assert.ok(answers.every(({ status }) => status === 200 || status === 503));
    for (const path of ['/healthz', '/readyz'])
      assert.equal((await world.request(path)).status, 200);
    return { refused: refused.length, answered: answers.length - refused.length };
  });
  await check('after its cooldown a failed source gets one probe and works again', async () => {
    await sleep(Math.max(0, 31_000 - (performance.now() - suspendedAt)));
    await world.seen.source();
    assert.equal((await report('broken', 'paper')).items, 20);
    assert.equal((await healthOf('broken')).health, 'healthy');
  });
  await check('more requests than allowed in a minute are refused', async () => {
    const statuses = [];
    for (let batch = 0; batch < 16; batch += 1) {
      const answers = await Promise.all(
        Array.from({ length: 20 }, () =>
          world.request('/api/v1/providers', { headers: world.key() }),
        ),
      );
      statuses.push(...answers.map(({ status }) => status));
      const limited = answers.find(({ status }) => status === 429);
      if (limited !== undefined) {
        assert.ok(Number(limited.headers['retry-after']) > 0);
        break;
      }
    }
    assert.ok(statuses.includes(429));
    assert.equal((await world.request('/healthz')).status, 200);
    return { accepted: statuses.filter((status) => status === 200).length };
  });
}
