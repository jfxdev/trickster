/**
 * Measures an image within the limits of `docker/compose.yaml`, against a synthetic source on the same machine:
 *
 *   node scripts/bench-container.mjs <image> <results.json> [seconds of sustained load, 300 by default]
 *
 * Needs what scripts/acceptance.mjs needs. Close everything else first. The numbers say something about this machine
 * only, and docs/benchmarks.md says how to read them. BENCH_CPUS=1 allows the container less than its 2 processors.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildPlugin, prepareProvider } from '../tests/acceptance/plugins.mjs';
import { createWorld, docker, SERVER_STATUS } from '../tests/acceptance/world.mjs';

const [image, file, seconds = '300'] = process.argv.slice(2);
assert.ok(image && file, 'Usage: bench-container.mjs <image> <results.json> [seconds]');
const cpuLimit = Number(process.env.BENCH_CPUS ?? 2);
const results = {};
const round = (value) => (value < 10 ? Math.round(value * 100) / 100 : Math.round(value));

/** A percentile is only stated if at least one measurement in a hundred, or twenty, is above it. */
function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (part) =>
    round(sorted[Math.min(sorted.length - 1, Math.ceil(part * sorted.length) - 1)]);
  return {
    ...{ n: sorted.length, min: round(sorted[0]), p50: at(0.5) },
    ...(sorted.length >= 20 ? { p95: at(0.95) } : {}),
    ...(sorted.length >= 100 ? { p99: at(0.99) } : {}),
    max: round(sorted.at(-1)),
  };
}
function note(name, value) {
  results[name] = value;
  console.log(name, JSON.stringify(value));
}
/** Faster would run into the limit of the API, 100 requests in a second at most. */
const CACHED_MS = 15;
const timed = async (work) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};
/** Starts one after the other at a steady pace, so that the limits on requests are not what is measured. */
async function measure(count, everyMs, work) {
  const values = [];
  for (let n = 0; n < count; n += 1) {
    const ms = await timed(() => work(n));
    values.push(ms);
    if (ms < everyMs) await sleep(everyMs - ms);
  }
  return summary(values);
}

const work = mkdtempSync(join(tmpdir(), 'trickstarr-bench-'));
const project = join(work, 'provider');
let world;
let peakMib = 0;
/** Does not block: a client whose answer has to wait for this would measure it, too. */
const inside = async (script) => {
  const command = ['exec', world.container(), 'sh', '-c', script];
  return (await promisify(execFile)('docker', command)).stdout.trim();
};
/** Memory of the container without the page cache, as `docker stats` shows it, and processor time so far. */
async function usage() {
  const script =
    'cd /sys/fs/cgroup; if [ -f memory.current ]; then ' +
    'echo $(($(cat memory.current) - $(sed -n "s/^inactive_file //p" memory.stat))) ' +
    '$(sed -n "s/^usage_usec //p" cpu.stat) $(cat pids.current); else ' +
    'echo $(($(cat memory/memory.usage_in_bytes) - $(sed -n "s/^total_inactive_file //p" memory/memory.stat))) ' +
    '$(($(cat cpuacct/cpuacct.usage) / 1000)) $(cat pids/pids.current); fi';
  const [bytes, micros, pids] = (await inside(script)).split(' ').map(Number);
  const mib = Math.round(bytes / 2 ** 20);
  peakMib = Math.max(peakMib, mib);
  return { mib, cpuSeconds: micros / 1e6, pids, at: performance.now() };
}
const serverRssMib = async () =>
  Math.round(Number(/VmRSS:\s+(\d+)/.exec(await inside(SERVER_STATUS))[1]) / 1024);
let unique = 0;
const search = async (keyword, providers, options) => {
  const { status, json, text } = await world.search(keyword, { providers, ...options });
  assert.equal(status, 200, text);
  assert.equal(json.partial, false, JSON.stringify(json.providers));
  return json;
};
const fresh = (keyword) => `${keyword} ${(unique += 1)}`;

try {
  prepareProvider(project);
  world = await createWorld({ image, name: 'bench', index: 60 });
  await world.startOutside();
  const fan = Array.from({ length: 8 }, (_, n) => `s${n}`);
  const plugins = [
    ...['paper', 'glass', 'kept'].map((id) => buildPlugin(project, { id })),
    ...fan.map((id) => buildPlugin(project, { id, allowedHosts: [`${id}.source.example`] })),
  ];
  const limits = {
    scraper: { requestsPerSecond: 10, burst: 20, globalRequestsPerSecond: 50, globalBurst: 100 },
    api: { requestsPerMinute: 6000 },
    logging: {},
  };
  const settings = world.manual(plugins, limits, { glass: { transport: 'browser' } });
  const container = { cpus: cpuLimit };
  const { HostConfig: host } =
    (world.configure({ settings, limits: container }),
    world.compose(['create', '--no-build', 'trickstarr']),
    world.inspect());
  note('environment', {
    date: new Date().toISOString(),
    processor: cpus()[0].model,
    processors: cpus().length,
    memoryGib: round(totalmem() / 2 ** 30),
    kernel: release(),
    system: /PRETTY_NAME="([^"]+)"/.exec(readFileSync('/etc/os-release', 'utf8'))[1],
    docker: docker(['version', '--format', '{{.Server.Version}}']).stdout,
    storage: docker(['info', '--format', '{{.Driver}}, cgroup {{.CgroupVersion}}']).stdout,
    limits: { cpus: host.NanoCpus / 1e9, memoryMib: host.Memory / 2 ** 20, pids: host.PidsLimit },
    image: docker(['image', 'inspect', image, '--format', '{{.Id}}']).stdout,
    revision: docker([
      'image',
      'inspect',
      image,
      '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ]).stdout,
  });

  // Starts. The first of each kind reads the files of the image from the disk.
  const drop = () => {
    try {
      writeFileSync('/proc/sys/vm/drop_caches', '3');
      return true;
    } catch {
      return false;
    }
  };
  const cold = [];
  const dropped = drop();
  for (let n = 0; n < 6; n += 1) {
    world.compose(['rm', '-sf', 'trickstarr']);
    drop();
    cold.push(await world.start());
  }
  note('cold start: new container, 11 plugins', { ...summary(cold), pageCacheDropped: dropped });
  const warm = [];
  const shutdown = [];
  for (let n = 0; n < 20; n += 1) {
    shutdown.push(await world.stop());
    warm.push(await world.start());
  }
  note('warm start: same container, 11 plugins', summary(warm));
  note('shutdown without work', summary(shutdown));
  await sleep(10_000);
  note('idle, no browser yet', {
    serverRssMib: await serverRssMib(),
    containerMib: (await usage()).mib,
  });

  // Searches.
  await search('delay20', ['paper']);
  note(
    'search over HTTP, source answers in 20 ms',
    await measure(300, 125, () => search(fresh('delay20'), ['paper'])),
  );
  note(
    'search of 8 sources at once, 20 ms each',
    await measure(150, 200, () => search(fresh('delay20'), fan)),
  );
  await search('paper', ['kept']);
  note(
    'the same search again, from the cache',
    await measure(500, CACHED_MS, () => search('paper', ['kept'])),
  );
  note(
    'first search with Chromium, which has to start',
    round(await timed(() => search(fresh('paper'), ['glass']))),
  );
  note('search with Chromium', await measure(100, 250, () => search(fresh('paper'), ['glass'])));
  note('idle, browser open', {
    serverRssMib: await serverRssMib(),
    containerMib: (await usage()).mib,
  });
  {
    const before = await usage();
    const started = performance.now();
    const values = [];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let n = 0; n < 10; n += 1)
          values.push(await timed(() => search(fresh('paper'), ['glass'])));
      }),
    );
    const lasted = (performance.now() - started) / 1000;
    note('4 clients with Chromium searches', {
      ...summary(values),
      perSecond: round(values.length / lasted),
      cpus: round(((await usage()).cpuSeconds - before.cpuSeconds) / lasted),
      containerMib: (await usage()).mib,
    });
  }

  // Artifacts. Each resolution asks the source twice and checks the metadata.
  const { items } = await search('paper', ['kept']);
  const torrent = items.find(({ metadata }) => metadata.name.endsWith('film-1'));
  const magnet = items.find(({ metadata }) => metadata.name.endsWith('film-5'));
  const resolves =
    ({ id }) =>
    async () =>
      assert.equal((await world.resolve(id)).status, 200);
  note('resolve torrent metadata', await measure(100, 220, resolves(torrent)));
  note('resolve a magnet link', await measure(100, 120, resolves(magnet)));
  await sleep(1000);
  const running = search(fresh('slow'), ['paper']);
  await sleep(300);
  note('shutdown during a search of 2 s', round(await world.stop()));
  await running;

  // Sustained load: 8 sources, Chromium, the cache and resolutions at once.
  await world.start();
  const until = performance.now() + Number(seconds) * 1000;
  const samples = [await usage()];
  const kinds = { 'search 8 sources': [], 'search with Chromium': [], cached: [], resolve: [] };
  let failures = 0;
  const client = async (kind, everyMs, act) => {
    while (performance.now() < until) {
      const ms = await timed(() =>
        act().catch((error) => {
          failures += 1;
          console.error(kind, error.message.slice(0, 200));
        }),
      );
      kinds[kind].push(ms);
      if (ms < everyMs) await sleep(everyMs - ms);
    }
  };
  const chosenRelease = (await search('paper', ['kept'])).items[1];
  const observer = (async () => {
    while (performance.now() < until) {
      await sleep(2000);
      samples.push({ ...(await usage()), rss: await serverRssMib() });
    }
  })();
  await Promise.all([
    client('search 8 sources', 400, () => search(fresh('delay20'), fan)),
    client('search with Chromium', 0, () => search(fresh('paper'), ['glass'])),
    client('search with Chromium', 0, () => search(fresh('paper'), ['glass'])),
    client('cached', 100, () => search('paper', ['kept'])),
    client('resolve', 1000, resolves(chosenRelease)),
    observer,
  ]);
  const part = (from, to, key) => {
    const chosen = samples
      .slice(1)
      .slice(Math.floor((samples.length - 1) * from), Math.ceil((samples.length - 1) * to));
    return Math.round(chosen.reduce((sum, sample) => sum + sample[key], 0) / chosen.length);
  };
  const [begin, end] = [samples[0], samples.at(-1)];
  note('sustained load', {
    seconds: Math.round((end.at - begin.at) / 1000),
    failures,
    ...Object.fromEntries(Object.entries(kinds).map(([kind, values]) => [kind, summary(values)])),
    cpus: round((end.cpuSeconds - begin.cpuSeconds) / ((end.at - begin.at) / 1000)),
    containerMib: {
      max: Math.max(...samples.map(({ mib }) => mib)),
      secondFifth: part(0.2, 0.4, 'mib'),
      lastFifth: part(0.8, 1, 'mib'),
    },
    serverRssMib: { secondFifth: part(0.2, 0.4, 'rss'), lastFifth: part(0.8, 1, 'rss') },
    maxTasks: Math.max(...samples.map(({ pids }) => pids)),
  });
  note('after the load', { shutdownMs: round(await world.stop()) });

  // Redis: one page fits into memory, so every second search needs the second level.
  Object.assign(world.variables, {
    TRICKSTARR_REDIS_PASSWORD: world.secrets.redisPassword,
    TRICKSTARR_REDIS_URL: `redis://:${world.secrets.redisPassword}@redis:6379`,
  });
  world.configure({ settings: { ...settings, cache: { maxEntries: 1 } } });
  const profile = ['--profile', 'redis'];
  await world.start({ profile, services: ['redis'] });
  await sleep(2000);
  const pair = ['paper a', 'paper b'];
  for (const title of pair) await search(title, ['kept']);
  note('a page from Redis', await measure(200, CACHED_MS, (n) => search(pair[n % 2], ['kept'])));
  const outage = () => measure(60, 125, () => search(fresh('delay20'), ['paper']));
  note('search over HTTP with Redis', await outage());
  world.compose([...profile, 'pause', 'redis']);
  note('the same while Redis hangs', await outage());
  world.compose([...profile, 'unpause', 'redis']);
  world.compose([...profile, 'kill', 'redis']);
  note('the same without Redis', await outage());
  await world.stop();

  // Plugins.
  for (const name of ['TRICKSTARR_REDIS_PASSWORD', 'TRICKSTARR_REDIS_URL'])
    world.variables[name] = '';
  const managed = { TRICKSTARR_PLUGIN_MODE: 'managed' };
  world.configure({ settings: { providers: { paper: {} } }, environment: managed });
  await world.start();
  const [plugin] = plugins;
  const upload = `/plugin-installations/upload?trusted=true&archiveDigest=${plugin.archiveSha256}`;
  const installs = [];
  const removals = [];
  const good = async (answer) => assert.ok((await answer).status < 300, (await answer).text);
  for (let n = 0; n < 20; n += 1) {
    const headers = { 'content-type': 'application/gzip' };
    installs.push(
      await timed(() => good(world.admin('POST', upload, { headers, body: plugin.archive }))),
    );
    if (n < 19) removals.push(await timed(() => good(world.admin('DELETE', '/plugins/paper'))));
  }
  note('install a plugin of ' + round(plugin.archive.length / 1024) + ' KiB', summary(installs));
  note('remove it', summary(removals));
  note('enable it', round(await timed(() => good(world.admin('POST', '/plugins/paper/enable')))));
  const activations = [];
  for (let n = 0; n < 10; n += 1)
    activations.push(
      await timed(async () => {
        await world.stop();
        await world.start();
      }),
    );
  note('restart that activates it, stop and start', summary(activations));
  world.configure({ environment: { ...managed, TRICKSTARR_SAFE_MODE: 'true' } });
  await world.stop();
  const safe = [await world.start()];
  for (let n = 0; n < 9; n += 1) {
    await world.stop();
    safe.push(await world.start());
  }
  note('start in safe mode', summary(safe));
  await sleep(10_000);
  note('idle in safe mode, no plugin', {
    serverRssMib: await serverRssMib(),
    containerMib: (await usage()).mib,
  });
} finally {
  world?.close();
  rmSync(work, { recursive: true, force: true });
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
}
