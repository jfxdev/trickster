/** The profile `redis`: a second level for the cache that may fail, hang and come back at any time. */
import assert from 'node:assert/strict';
import { buildPlugin } from '../plugins.mjs';
import { until } from '../world.mjs';

export default async function redis({ world, check, project }) {
  const scraper = { requestsPerSecond: 10, burst: 20 };
  // Room for one page in memory, so that the second one pushes the first out to Redis.
  const settings = world.manual([buildPlugin(project, { id: 'paper' })], {
    scraper,
    cache: { maxEntries: 1 },
  });
  Object.assign(world.variables, {
    TRICKSTARR_REDIS_PASSWORD: world.secrets.redisPassword,
    TRICKSTARR_REDIS_URL: `redis://:${world.secrets.redisPassword}@redis:6379`,
  });
  world.configure({ settings });
  const profile = ['--profile', 'redis'];
  const compose = (...args) => world.compose([...profile, ...args]);
  const cli = (...args) => compose('exec', '-T', 'redis', 'redis-cli', ...args).stdout;
  const search = async (title) => {
    const started = performance.now();
    const { json, status, text } = await world.search(title);
    assert.equal(status, 200, text);
    assert.equal(json.items.length, 20, JSON.stringify(json.providers));
    return Math.round(performance.now() - started);
  };
  const requests = async () =>
    (await world.seen.source()).filter(({ kind }) => kind === 'request').length;
  const failures = async () => {
    const { text } = await world.request('/metrics', { headers: world.key() });
    return Number(/^trickstarr_shared_cache_unavailable_total (\d+)/m.exec(text)[1]);
  };
  const storedAndFound = async (label) => {
    await requests();
    await search(`paper ${label} one`);
    await search(`paper ${label} two`);
    assert.equal(await requests(), 2);
    await search(`paper ${label} one`);
    return (await requests()) === 0;
  };

  await check('starts with Redis and says so', async () => {
    await world.start({ profile, services: ['redis'] });
    await until('the connection', () => world.logs().includes('redis cache connected'));
  });
  await check('finds in Redis what did not fit into memory', async () => {
    assert.equal(await storedAndFound('first'), true, 'the source was asked again');
  });
  await check('what is stored has a lifetime and cannot be read by others', () => {
    const keys = cli('--scan').split('\n').filter(Boolean);
    assert.ok(keys.length >= 2, `${keys.length} keys`);
    for (const key of keys) assert.doesNotMatch(key, /lighthouse|first one/i);
    const values = keys.map((key) => cli('--no-raw', 'dump', key)).join('');
    assert.doesNotMatch(values, /Lighthouse|film-1|"title"/);
    const forever = keys.filter((key) => Number(cli('pttl', key)) < 0);
    assert.ok(forever.length <= 1, `${forever} never expire`);
    return { keys: keys.length };
  });
  await check('without Redis, searches go on, and it is counted', async () => {
    const before = await failures();
    compose('kill', 'redis');
    const ms = [await search('paper down one'), await search('paper down two')];
    assert.ok(Math.max(...ms) < 3000, `${ms} ms`);
    assert.ok((await failures()) > before);
    assert.equal((await world.request('/readyz')).status, 200);
    return { ms };
  });
  await check('connects again by itself, and uses nothing from before', async () => {
    compose('start', 'redis');
    await until('the cache', () => storedAndFound(`again ${Math.random()}`), { everyMs: 500 });
  });
  await check('a Redis that hangs delays searches only a little', async () => {
    compose('pause', 'redis');
    const ms = [];
    for (let n = 0; n < 4; n += 1) ms.push(await search(`paper hang ${n}`));
    compose('unpause', 'redis');
    assert.ok(Math.max(...ms) < 3000, `${ms} ms`);
    await until('the cache', () => storedAndFound(`thawed ${Math.random()}`), { everyMs: 500 });
    return { ms };
  });
  await check('a restart does not use old pages', async () => {
    await search('paper kept');
    await search('paper other');
    await world.stop();
    await world.start({ profile });
    await until('the connection', () => world.logs().includes('redis cache connected'));
    await requests();
    await search('paper kept');
    assert.equal(await requests(), 1);
  });
  await check('starts although Redis refuses the password, and does not log it', async () => {
    Object.assign(world.variables, {
      TRICKSTARR_REDIS_URL: 'redis://:wrong-redis-password@redis:6379',
    });
    await world.stop();
    await world.start({ profile });
    await search('paper refused');
    assert.doesNotMatch(world.logs(), /wrong-redis-password/);
    assert.equal(world.logs().includes(world.secrets.redisPassword), false);
  });
}
