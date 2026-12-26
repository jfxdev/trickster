/** What sources, pages and names can and cannot make the server do. Every provider is one scenario's own. */
import assert from 'node:assert/strict';
import { buildPlugin } from '../plugins.mjs';
import { docker, until } from '../world.mjs';

const HTTP = [
  'plain',
  'inward',
  'metadata',
  'mixed',
  'rebind',
  'redirect',
  'huge',
  'bomb',
  'drift',
];
const BROWSER = ['page', 'page-inward', 'page-large'];

export default async function network({ world, check, project }) {
  const plugins = [...HTTP, ...BROWSER].map((id) => buildPlugin(project, { id }));
  const scraper = { requestsPerSecond: 10, burst: 20, maxRetries: 0 };
  const configs = Object.fromEntries(BROWSER.map((id) => [id, { transport: 'browser' }]));
  world.configure({ settings: world.manual(plugins, { scraper }, configs) });
  await world.start();

  /** Searches with one provider and returns its report. */
  const report = async (id, title) => {
    const { status, json, text } = await world.search(title, { providers: [id] });
    assert.equal(status, 200, text);
    return { items: json.items.length, code: json.providers[0].error?.code };
  };
  const refused = async (id, title) => {
    const { items, code } = await report(id, title);
    assert.equal(items, 0);
    assert.ok(code !== undefined, 'it was not refused');
    return code;
  };
  const nothingReached = async () => assert.deepEqual(await world.seen.canary(), []);
  const requestsSeen = async () =>
    (await world.seen.source()).filter(({ kind }) => kind === 'request');

  await check('the canary would notice a connection from the container', async () => {
    // Without a limit of its own the network lets the container through, so what follows proves the policy.
    const probe = `require('net').connect(443, 'private.source.example').on('close', () => process.exit(0))`;
    world.inside(['node', '-e', probe]);
    assert.equal((await world.seen.canary()).length, 1);
  });
  await check('a declared host with a private address is not reached', async () => {
    const code = await refused('inward', 'via private');
    await nothingReached();
    return { code };
  });
  await check('nor one with the address of cloud metadata', async () => {
    return { code: await refused('metadata', 'via metadata') };
  });
  await check('nor one with a public and a private address', async () => {
    const code = await refused('mixed', 'via mixed');
    await nothingReached();
    assert.deepEqual(await requestsSeen(), []);
    return { code };
  });
  await check(
    'a name that turns to a private address after the first answer leads nowhere',
    async () => {
      await world.seen.source();
      const outcomes = [];
      for (let turn = 0; turn < 4; turn += 1) {
        outcomes.push((await report('rebind', `via rebind ${turn}`)).code ?? 'served');
      }
      const answers = (await world.seen.source()).filter(({ name }) => name?.startsWith('rebind'));
      assert.ok(
        answers.some(({ addresses }) => addresses[0].startsWith('10.')),
        'no private answer',
      );
      assert.ok(outcomes.includes('served') && outcomes.some((code) => code !== 'served'));
      await nothingReached();
      return { outcomes };
    },
  );
  for (const where of ['foreign', 'private', 'metadata', 'endless']) {
    await check(`a redirect is refused: ${where}`, async () => {
      await world.seen.source();
      const code = await refused('redirect', `${where}-redirect`);
      const requests = await requestsSeen();
      assert.deepEqual([...new Set(requests.map(({ host }) => host))], ['files.source.example']);
      if (where === 'endless') assert.equal(requests.length, 6);
      else assert.equal(requests.length, 1);
      await nothingReached();
      return { code, requests: requests.length };
    });
  }

  await check('hostile markup reaches the declared source only, and only reads', async () => {
    await world.seen.source();
    const { code } = await report('page', 'page hostile');
    assert.equal(code, undefined, 'the page itself was not served');
    const events = await world.seen.source();
    const requests = events.filter(({ kind }) => kind === 'request');
    assert.deepEqual([...new Set(requests.map(({ host }) => host))], ['files.source.example']);
    assert.deepEqual([...new Set(requests.map(({ method }) => method))], ['GET']);
    const names = new Set(events.filter(({ kind }) => kind === 'dns').map(({ name }) => name));
    assert.equal(names.has('foreign.example'), false, 'an undeclared name was looked up');
    await nothingReached();
    assert.doesNotMatch(world.logs(), /"statusCode":404/, 'the page reached the API');
    return { requests: requests.length, names: [...names] };
  });
  await check('a page cannot lead the browser to a private address', async () => {
    const code = await refused('page-inward', 'via private');
    await nothingReached();
    return { code };
  });
  await check('a page has a limited number of requests', async () => {
    await world.seen.source();
    const { code } = await report('page', 'page many');
    const requests = (await requestsSeen()).length;
    assert.ok(requests <= 100, `${requests} requests`);
    return { requests, code: code ?? 'served' };
  });

  const peakMib = () => {
    const text = world.inside(['cat', '/sys/fs/cgroup/memory/memory.max_usage_in_bytes'], {
      status: null,
    });
    const value = /^\d+$/.test(text.stdout)
      ? text.stdout
      : world.inside(['cat', '/sys/fs/cgroup/memory.peak']).stdout;
    return Math.round(Number(value) / 2 ** 20);
  };
  await check('an endless answer and a decompression bomb end at the limit', async () => {
    const before = peakMib();
    const codes = [await refused('huge', 'huge'), await refused('bomb', 'bomb')];
    const grownMib = peakMib() - before;
    assert.ok(grownMib < 100, `memory has grown by ${grownMib} MiB`);
    return { codes, grownMib };
  });
  await check('a page with far too much content is refused, and the next one works', async () => {
    const code = await refused('page-large', 'page dom');
    assert.equal((await report('page-large', 'paper')).items, 20);
    return { code };
  });
  await check('a changed source is told from one that cannot be reached', async () => {
    assert.equal(await refused('drift', 'drift'), 'PARSE_FAILED');
    assert.equal(await refused('drift', 'broken'), 'UNAVAILABLE');
  });

  await check(
    'a renderer has the sandbox of Chromium on top of that of the container',
    async () => {
      const abort = new AbortController();
      const endless = world
        .search('page loop', { providers: ['page-large'], signal: abort.signal })
        .catch((error) => error.name);
      // The brackets keep the shell from finding itself. Its own user namespace comes last.
      const script =
        'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null | grep -q "[t]ype=renderer" && ' +
        'echo "$(readlink $p/ns/user || echo hidden) $(sed -n "s/Seccomp_filters:.//p" $p/status)"; done; ' +
        'echo "$(readlink /proc/self/ns/user) $(sed -n "s/Seccomp_filters:.//p" /proc/self/status)"';
      const processes = await until('a renderer', () => {
        const lines = world.inside(['sh', '-c', script]).stdout.split('\n');
        return lines.length > 1 ? lines : undefined;
      });
      const commands = world.inside(['sh', '-c', 'cat /proc/[0-9]*/cmdline | tr "\\0" " "']).stdout;
      abort.abort();
      assert.equal(await endless, 'AbortError');
      const own = processes.pop().split(' ');
      for (const line of processes) {
        const [namespace, filters] = line.split(' ');
        assert.notEqual(namespace, own[0], 'a renderer shares the user namespace of the server');
        assert.ok(Number(filters) > Number(own[1]), 'a renderer has no filter of its own');
      }
      assert.doesNotMatch(commands, /--no-sandbox|--disable-setuid-sandbox|--disable-seccomp/);
      return { renderers: processes, server: own.join(' ') };
    },
  );
  await check('after a page that never stops was given up, the next one works', async () => {
    assert.equal((await report('page-large', 'paper after loop')).items, 20);
  });
  await check('the container has no privileges', () => {
    const { HostConfig: host, Config: config } = world.inspect();
    assert.deepEqual([host.Privileged, host.CapDrop, host.CapAdd], [false, ['ALL'], null]);
    assert.equal(config.User, '10001:10001');
    assert.ok(host.SecurityOpt.some((option) => option.startsWith('seccomp=')));
    assert.ok(host.SecurityOpt.some((option) => option.startsWith('no-new-privileges')));
  });
  await check(
    'without the seccomp profile there is an error, not a browser without a sandbox',
    () => {
      const probe =
        "import('playwright-core').then(({ chromium }) => chromium.launch({ chromiumSandbox: true }))" +
        '.then(() => process.exit(3), () => process.exit(7))';
      const command = ['--entrypoint', 'node', world.inspect().Config.Image, '-e', probe];
      const inServer = ['--workdir', '/app/apps/server', '--network', 'none', '--cap-drop', 'ALL'];
      docker(['run', '--rm', ...inServer, ...command], { status: 7 });
      // The same command works with the profile, so it is the sandbox that fails above.
      const profile = `seccomp=${new URL('../../../docker/seccomp.json', import.meta.url).pathname}`;
      docker(['run', '--rm', ...inServer, '--security-opt', profile, ...command], { status: 3 });
    },
  );
}
