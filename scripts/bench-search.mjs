/**
 * Measures the search fan-out with synthetic providers that answer after a fixed delay. Everything
 * except the network is real. Run `pnpm build` first. Not a CI gate: timings depend on the machine.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApplication, staticProviderLoader } from '../apps/server/dist/index.js';
import { defineProvider } from '../packages/sdk/dist/index.js';

const RUNS = 15;
const LATENCY_MS = 20;
const RELEASES = 100;
const CONCURRENCY = 8; // The default of `search.concurrency`.
const { signal } = new AbortController();
const directory = mkdtempSync(join(tmpdir(), 'trickstarr-bench-'));

const release = (provider, index) => ({
  ref: `${provider}:${index}`,
  category: 'movie',
  metadata: {
    name: `Synthetic release ${index}`,
    description: 'Invented for a benchmark. '.repeat(10),
    bio: null,
    releaseDate: null,
    attributes: { year: 2000, languages: ['pt-BR', 'en'], quality: '1080p' },
  },
  // Every third release exists at every provider.
  infoHash: index % 3 === 0 ? index.toString(16).padStart(40, '0') : null,
  sizeBytes: null,
  seeders: null,
});

const synthetic = (id) =>
  defineProvider({
    manifest: {
      manifestVersion: 1,
      id,
      version: '1.0.0',
      sdk: '^0.2.0',
      categories: ['movie'],
      capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
      allowedHosts: ['files.bench.example'],
      ratePolicy: { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 },
      cachePolicy: { searchTtlSeconds: 300, emptyTtlSeconds: 30, healthTtlSeconds: 30 },
      configSchema: { type: 'object', additionalProperties: false },
      maintainers: [{ name: 'Benchmark' }],
    },
    async search() {
      await sleep(LATENCY_MS);
      return { items: Array.from({ length: RELEASES }, (_, index) => release(id, index)) };
    },
    resolve: () => Promise.reject(new Error('not measured')),
    health: () => Promise.reject(new Error('not measured')),
  });

async function measure(count) {
  const ids = Array.from({ length: count }, (_, index) => `bench-${index}`);
  const file = join(directory, 'trickstarr.yaml');
  const enabled = ids.map((id) => `  ${id}: { enabled: true }`).join('\n');
  writeFileSync(file, `version: 1\nproviders:\n${enabled}\n`);
  const application = await createApplication({
    env: {
      TRICKSTARR_PASSWORD: 'benchmark-only-password',
      TRICKSTARR_API_KEY: 'benchmark-only-key-'.repeat(3),
      TRICKSTARR_LOG_LEVEL: 'silent',
      TRICKSTARR_CONFIG_FILE: file,
    },
    loader: staticProviderLoader(ids.map(synthetic)),
  });
  const search = async (title) => {
    const start = performance.now();
    const query = { category: 'movie', title, pageSize: 25 };
    const { items, partial } = await application.search.search({ query }, { signal });
    if (items.length !== 25 || partial) throw new Error('unexpected result');
    return performance.now() - start;
  };
  const median = async (title) => {
    const times = [];
    for (let run = 0; run < RUNS; run++) times.push(await search(title(run)));
    return times.sort((one, other) => one - other)[Math.floor(RUNS / 2)].toFixed(1);
  };
  await search('warm-up');
  const cold = await median((run) => `cold ${run}`);
  const cached = await median(() => 'warm-up');
  const start = performance.now();
  await Promise.all(Array.from({ length: 8 }, () => search('together')));
  const together = (performance.now() - start).toFixed(1);
  await application.stop();
  return {
    providers: count,
    'waiting for sources (ms)': Math.ceil(count / CONCURRENCY) * LATENCY_MS,
    'cold (ms)': Number(cold),
    'cached (ms)': Number(cached),
    '8 identical at once (ms)': Number(together),
  };
}

try {
  const rows = [];
  for (const count of [1, 8, 32, 64]) rows.push(await measure(count));
  console.table(rows);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
