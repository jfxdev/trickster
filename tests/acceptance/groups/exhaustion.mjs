/** Memory, processes and disk space of the container run out. The server must stay, and recover when they are back. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildPlugin } from '../plugins.mjs';
import { until } from '../world.mjs';

export default async function exhaustion({ world, check, project }) {
  const ids = ['paper', 'glass', 'memory', 'endless', 'many'];
  const plugins = ids.map((id) => buildPlugin(project, { id }));
  const browser = { transport: 'browser' };
  const settings = world.manual(
    plugins,
    { scraper: { requestsPerSecond: 10, burst: 20, maxRetries: 0 } },
    { glass: browser, memory: browser, endless: browser },
  );
  world.configure({ settings });
  await world.start();
  const { StartedAt: startedAt } = world.inspect().State;
  let turn = 0;
  const search = async (id, title = 'paper') => {
    const { json } = await world.search(`${title} ${(turn += 1)}`, { providers: [id] });
    return { items: json.items.length, code: json.providers[0].error?.code };
  };
  const isHealthy = async () => {
    for (const path of ['/healthz', '/readyz']) {
      assert.equal((await world.request(path, { timeoutMs: 5000 })).status, 200);
    }
    const { State: state } = world.inspect();
    assert.deepEqual(
      [state.Running, state.StartedAt],
      [true, startedAt],
      'the server was restarted',
    );
  };
  const recovers = () =>
    until('a page', async () => (await search('glass')).items === 20, {
      everyMs: 500,
      timeoutMs: 40_000,
    });
  const memoryOf = () => {
    const files = ['memory.current', 'memory/memory.usage_in_bytes'].map(
      (f) => `/sys/fs/cgroup/${f}`,
    );
    const text = world.inside(['sh', '-c', `cat ${files.join(' ')} 2>/dev/null || true`]).stdout;
    return Math.round(Number(text) / 2 ** 20);
  };

  await check('works before', async () => {
    assert.equal((await search('glass')).items, 20);
    assert.equal((await search('paper')).items, 20);
    return { mib: memoryOf() };
  });
  await check('a page that takes all memory ends alone', async () => {
    const page = search('memory', 'page memory');
    let peak = 0;
    let done = false;
    void page.finally(() => (done = true));
    while (!done) {
      peak = Math.max(peak, memoryOf());
      assert.equal((await search('paper')).items, 20, 'other searches do not work meanwhile');
      await sleep(200);
    }
    const { code } = await page;
    assert.ok(code !== undefined);
    await isHealthy();
    await recovers();
    return {
      code,
      peakMib: peak,
      afterMib: memoryOf(),
      oomKilled: world.inspect().State.OOMKilled,
    };
  });
  await check('a page that computes forever is ended, and leaves nothing running', async () => {
    const { code } = await search('endless', 'page loop');
    assert.equal(code, 'TIMEOUT');
    await isHealthy();
    await recovers();
    const busy = world.inside([
      'sh',
      '-c',
      'a=$(cat /proc/[0-9]*/stat 2>/dev/null | awk "{s+=\\$14+\\$15} END {print s}"); sleep 1; b=$(cat /proc/[0-9]*/stat 2>/dev/null | awk "{s+=\\$14+\\$15} END {print s}"); echo $((b-a))',
    ]).stdout;
    assert.ok(Number(busy) < 50, `${busy} % of a processor`);
    return { cpuPercentAfter: Number(busy) };
  });
  await check(
    'without a free process number, HTTP goes on, and Chromium comes back later',
    async () => {
      // Ends the browser first, because a running one needs few new processes.
      world.inside([
        'sh',
        '-c',
        'kill -9 $(grep -l "[h]eadless" /proc/[0-9]*/cmdline | cut -d/ -f3) 2>/dev/null; true',
      ]);
      const fill = world.compose(
        [
          'exec',
          '-T',
          '-d',
          'trickstarr',
          'sh',
          '-c',
          'n=0; while [ $n -lt 600 ]; do sleep 12 & n=$((n+1)); done; wait',
        ],
        { status: null },
      );
      assert.equal(fill.status, 0);
      await sleep(3000);
      assert.equal((await search('paper')).items, 20);
      const page = await search('glass');
      await isHealthyWithoutExec();
      await sleep(11_000);
      await recovers();
      await isHealthy();
      return { page: page.code ?? 'served' };
    },
  );
  async function isHealthyWithoutExec() {
    assert.equal((await world.request('/healthz', { timeoutMs: 5000 })).status, 200);
  }
  await check('with a full /tmp, HTTP goes on, and Chromium comes back later', async () => {
    world.inside(['sh', '-c', 'dd if=/dev/zero of=/tmp/full bs=1M count=600 2>/dev/null; true']);
    assert.equal((await search('paper')).items, 20);
    const page = await search('glass');
    await isHealthy();
    world.inside(['rm', '/tmp/full']);
    await recovers();
    return { page: page.code ?? 'served' };
  });
  await check('stops cleanly after all of it', async () => {
    return { shutdownMs: Math.round(await world.stop({ oomKilled: true })) };
  });
}
