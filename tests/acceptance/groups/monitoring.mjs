/** The monitoring example with a real Prometheus, and what metrics and logs may and may not say. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPlugin } from '../plugins.mjs';
import { until } from '../world.mjs';

export default async function monitoring({ world, check, project }) {
  const plugins = ['paper', 'blocked', 'drifted'].map((id) => buildPlugin(project, { id }));
  const scraper = {
    requestsPerSecond: 10,
    burst: 20,
    globalRequestsPerSecond: 50,
    globalBurst: 100,
  };
  world.configure({
    settings: world.manual(plugins, {
      ...{
        scraper,
        api: { requestsPerMinute: 6000, maxConcurrentRequests: 8 },
        search: { maxDepth: 2 },
      },
    }),
  });
  world.monitor();
  await world.start();
  const metrics = async () => (await world.request('/metrics', { headers: world.key() })).text;
  const samples = (text) => text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  const ask = async (path) => {
    const response = await fetch(`http://${world.at.prometheus}:9090/api/v1/${path}`);
    return (await response.json()).data;
  };
  const query = async (expression) =>
    (await ask(`query?query=${encodeURIComponent(expression)}`)).result;

  await check('promtool accepts the configuration, the alerts and the metrics', async () => {
    const promtool = (args, input) =>
      world.compose(
        ['run', '--rm', '-T', '--no-deps', '--entrypoint', 'promtool', 'prometheus', ...args],
        { input },
      ).output;
    assert.match(
      promtool(['check', 'config', '/etc/prometheus/prometheus.yaml']),
      /SUCCESS: \d+ rules/,
    );
    promtool(['check', 'metrics'], await metrics());
  });
  await check('Prometheus reads the metrics with the API key from a file', async () => {
    world.compose(['up', '-d', '--no-build', 'prometheus']);
    const target = await until(
      'the first scrape',
      async () => {
        const data = await ask('targets').catch(() => undefined);
        const [active] = data?.activeTargets ?? [];
        return active === undefined || active.health === 'unknown' ? undefined : active;
      },
      { timeoutMs: 60_000, everyMs: 500 },
    );
    assert.equal(target.health, 'up', target.lastError);
    const [{ metric }] = await query('trickstarr_build_info');
    return { version: metric.version };
  });

  await check(
    'labels do not grow with what is searched, and nobody can put a text into them',
    async () => {
      await world.search('paper zero');
      await world.search('challenge', { providers: ['blocked'] });
      await world.search('drift', { providers: ['drifted'] });
      await world.request('/no/such/path-before', { headers: world.key() });
      const before = samples(await metrics()).length;
      for (let batch = 0; batch < 10; batch += 1) {
        await Promise.all([
          ...Array.from({ length: 6 }, (_, n) =>
            world.search(`paper private-title-${batch}-${n}`, { providers: ['paper'] }),
          ),
          world.request(`/no/such/path-${batch}`, {
            headers: { 'x-api-key': `wrong-${batch % 2}` },
          }),
          world.request(`/api/v1/releases/unknown-${batch}/resolve`, {
            method: 'POST',
            headers: world.key(),
          }),
        ]);
      }
      const text = await metrics();
      const added = samples(text).length - before;
      assert.ok(added < 60, `${added} more series`);
      assert.doesNotMatch(
        text,
        /private-title|such\/path|unknown-\d|wrong-\d|Paper|source\.example|\d+\.\d+\.\d+\.\d+/,
      );
      for (const secret of Object.values(world.secrets)) assert.equal(text.includes(secret), false);
      return { series: before, added };
    },
  );
  await check('has every metric of the documentation with its type, and no other', async () => {
    // Some appear with the first event only.
    await world.request('/api/v1/providers', { headers: { 'x-api-key': 'wrong' } });
    await world.search('paper', { cursor: 'wrong' });
    await world.search('blocked again', { providers: ['blocked'] });
    await world.search('gateway', { providers: ['drifted'] });
    for (let cursor, page = 0; page < 3 && cursor !== null; page += 1) {
      ({ nextCursor: cursor } = (
        await world.search('paper deep', { providers: ['paper'], cursor })
      ).json);
    }
    await Promise.all(
      Array.from({ length: 50 }, () => world.search('slow', { providers: ['paper'] })),
    );
    const page = readFileSync(new URL('../../../docs/observability.md', import.meta.url), 'utf8');
    const rows = page.split('\n').filter((line) => line.startsWith('| `trickstarr_'));
    const known = (name) => !name.endsWith('_sum');
    const documented = new Set(
      rows.flatMap((row) => row.split('|')[1].match(/trickstarr_\w+/g)).filter(known),
    );
    const text = await metrics();
    const types = new Map(
      [...text.matchAll(/^# TYPE (trickstarr_\w+) (\w+)$/gm)].map(([, name, type]) => [name, type]),
    );
    assert.deepEqual(
      [...types.keys()].filter((name) => !documented.has(name)),
      [],
    );
    assert.deepEqual(
      [...documented].filter((name) => !types.has(name)),
      [],
    );
    for (const [name, type] of types) {
      const expected = name.endsWith('_total')
        ? 'counter'
        : name.endsWith('_seconds') && !name.includes('cooldown')
          ? 'histogram'
          : 'gauge';
      assert.equal(type, expected, name);
    }
    return { metrics: types.size };
  });
  await check('shows queues, cache, health and waiting times of a small storm', async () => {
    await world.search('paper private-title-0-0', { providers: ['paper'] });
    const text = await metrics();
    const value = (start) => {
      const line = samples(text).find((one) => one.startsWith(start));
      assert.ok(line, `no ${start}`);
      return Number(line.split(' ').at(-1));
    };
    assert.ok(
      value('trickstarr_cache_requests_total{provider="paper",operation="search",outcome="hit"') >=
        1,
    );
    assert.ok(
      value('trickstarr_cache_requests_total{provider="paper",operation="search",outcome="miss"') >=
        60,
    );
    assert.ok(value('trickstarr_cache_bytes{cache="search"}') > 1000);
    assert.equal(value('trickstarr_source_health{provider="blocked",health="blocked"}'), 1);
    assert.ok(value('trickstarr_source_cooldown_seconds{provider="blocked"}') > 800);
    assert.ok(
      value(
        'trickstarr_provider_calls_total{provider="drifted",operation="search",outcome="PARSE_FAILED"}',
      ) >= 1,
    );
    assert.equal(value('trickstarr_queue_limit{queue="sources"}'), 100);
    value('trickstarr_wait_seconds_count{for="rate-limit"}');
  });
  await check('the alert for a blocked source is raised by Prometheus', async () => {
    const alerts = await until(
      'the alert',
      async () => {
        const found = (await ask('alerts')).alerts.filter(({ state }) => state === 'firing');
        return found.length > 0 ? found : undefined;
      },
      { timeoutMs: 90_000, everyMs: 1000 },
    );
    const blocked = alerts.find(({ labels }) => labels.alertname === 'TrickstarrSourceBlocked');
    assert.equal(blocked.labels.provider, 'blocked');
    assert.match(blocked.annotations.summary, /^blocked asks/);
    const { groups } = await ask('rules');
    assert.deepEqual(
      groups[0].rules.filter(({ health }) => health !== 'ok'),
      [],
    );
  });
  await check('one identifier leads from an error to its lines in the log', async () => {
    const { json, headers } = await world.resolve('no-such-release');
    const { requestId } = json.error;
    const lines = world
      .logs()
      .split('\n')
      .filter((line) => line.includes(requestId));
    assert.ok(lines.length >= 1);
    assert.equal(JSON.parse(lines[0]).requestId, requestId);
    const changed = world
      .logs()
      .split('\n')
      .filter((line) => line.includes('source health changed') && line.includes('"blocked"'))
      .map((line) => JSON.parse(line));
    assert.ok(changed.length > 0);
    const [{ requestId: cause }] = changed;
    assert.ok(
      world
        .logs()
        .split('\n')
        .some((line) => line.includes(cause) && line.includes('request completed')),
    );
    return { header: headers['x-request-id'] !== undefined };
  });
  await check('and the log has no title, path, address or credential', () => {
    const log = world
      .logs()
      .split('\n')
      .filter((line) => !line.includes('Server listening'))
      .join('\n');
    assert.doesNotMatch(log, /private-title|path-\d|Paper Lighthouse|10\.91\./);
    for (const secret of Object.values(world.secrets)) assert.equal(log.includes(secret), false);
  });
}
