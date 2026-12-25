// Runs inside the container, from standard input. Starts the server's own browser pool, looks at
// the processes it creates and prints one line of JSON.
import { readdirSync, readFileSync } from 'node:fs';
import { createBrowserPool } from '/app/apps/server/dist/infrastructure/scraper/browser-pool.js';

const read = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};
const field = (status, name) => new RegExp(`^${name}:\\s+(.*)$`, 'm').exec(status)?.[1];
const filters = (status) => Number(field(status, 'Seccomp_filters'));

// cgroup v2, then v1.
const megabytes = (...paths) => {
  const value = paths.map(read).find((text) => text !== undefined);
  return value === undefined ? null : Math.round(Number(value) / 1024 / 1024);
};
const memory = () =>
  megabytes('/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes');

const own = filters(read('/proc/self/status'));
const failure = [];
const pool = createBrowserPool({
  env: process.env,
  // Nothing is loaded over the network here, so no egress proxy has to be trusted.
  trustedKey: Buffer.alloc(32).toString('base64'),
  onLaunchFailure: (error) => failure.push(error.message),
});
const signal = AbortSignal.timeout(30_000);
const page = `<title>works</title>${'<p>text</p>'.repeat(20_000)}`;
const result = { memory: { beforeBrowserMiB: memory() } };

try {
  // Two at once, which is what the server allows by default.
  let arrived = 0;
  let release;
  const both = new Promise((resolve) => (release = resolve));
  await Promise.all(
    [1, 2].map(() =>
      pool.withContext({}, signal, async (context) => {
        const tab = await context.newPage();
        await tab.setContent(page);
        result.title = await tab.title();
        result.version = context.browser().version();
        if (++arrived === 2) release();
        await both;

        const processes = readdirSync('/proc')
          .filter((name) => /^\d+$/.test(name))
          .map((pid) => ({
            command: read(`/proc/${pid}/cmdline`) ?? '',
            status: read(`/proc/${pid}/status`) ?? '',
          }));
        result.processes = processes.length;
        // Threads count towards the container's PID limit.
        result.tasks = Number(
          read('/sys/fs/cgroup/pids.current') ?? read('/sys/fs/cgroup/pids/pids.current'),
        );
        result.unsandboxed = processes.some(({ command }) => /--no-sandbox/.test(command));
        result.renderers = processes
          .filter(({ command }) => command.includes('--type=renderer'))
          .map(({ status }) => ({
            // A second number is the process's ID in a PID namespace of its own.
            namespaced: (field(status, 'NSpid') ?? '').split(/\s+/).length > 1,
            filtered: field(status, 'Seccomp') === '2' && filters(status) > own,
          }));
        result.memory.twoPagesMiB = memory();
      }),
    ),
  );
} catch (error) {
  result.error = [error.message, ...failure].join(': ');
} finally {
  await pool.close();
}
result.memory.peakMiB = megabytes(
  '/sys/fs/cgroup/memory.peak',
  '/sys/fs/cgroup/memory/memory.max_usage_in_bytes',
);
console.log(JSON.stringify(result));
