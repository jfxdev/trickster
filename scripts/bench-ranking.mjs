/**
 * Measures ranking alone, with synthetic releases that are the same in every run. A search ranks at
 * most 100; the larger set shows how the cost grows. Run `pnpm build` first. Not a CI gate: timings
 * depend on the machine.
 */
import { performance } from 'node:perf_hooks';
import { createWeightedRanker, DEFAULT_RANKING } from '../apps/server/dist/index.js';
import { searchQuerySchema } from '../packages/sdk/dist/index.js';

const RUNS = 60;
const WARM_UP = 20;
const TITLES = [
  'The Paper Lighthouse',
  'Paper Lighthouse, The',
  'O Farol de Papel',
  'O Coração de Papel',
  'Harbor of Clocks',
  'Große Straße aus Papier',
  'Бумажный маяк',
  '紙の灯台',
];
const query = searchQuerySchema.parse({
  category: 'movie',
  title: 'The Paper Lighthouse',
  aliases: ['O Farol de Papel', 'El faro de papel', '紙の灯台'],
  year: 2021,
  language: 'pt-BR',
});
// The longest title and aliases a query may have.
const longest = searchQuerySchema.parse({
  ...query,
  title: 'é'.repeat(200),
  aliases: Array.from({ length: 10 }, (_, index) => `${index}${'ab '.repeat(66)}`),
});
const ranker = createWeightedRanker(DEFAULT_RANKING.weights);
const request = { preferences: { quality: '1080p', edition: 'extended' }, priorityOf: () => 0 };

const release = (index, name, attributes) => ({
  release: {
    id: String(index),
    providerId: 'bench',
    category: 'movie',
    metadata: { name, description: null, bio: null, releaseDate: null, attributes },
    infoHash: null,
    sizeBytes: index % 2 === 0 ? 1 : null,
    seeders: index % 3 === 0 ? index : null,
    provenance: {},
  },
});
const complete = (index) =>
  release(index, `${TITLES[index % TITLES.length]} ${index % 5}`, {
    year: 2015 + (index % 10),
    languages: ['pt-BR', 'en'],
    quality: '1080p',
    edition: 'Extended',
    genres: ['Drama'],
  });
const incomplete = (index) =>
  release(index, TITLES[index % TITLES.length], index % 2 === 0 ? {} : { year: 'soon' });
const hostile = (index) =>
  release(index, ['é', 'ab ', 'ﷺ', "a' "][index % 4].repeat(120), {
    languages: Array.from({ length: 50 }, () => 'not a language tag'),
    genres: Array.from({ length: 50 }, () => 'x'.repeat(100)),
  });

function measure(name, count, make, asked = query) {
  const items = Array.from({ length: count }, (_, index) => make(index));
  const times = [];
  let heap = 0;
  for (let run = 0; run < WARM_UP + RUNS; run++) {
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    const ranked = ranker.rank({ query: asked, ...request }, items);
    const time = performance.now() - start;
    if (ranked.length !== count) throw new Error('unexpected result');
    if (run < WARM_UP) continue;
    times.push(time);
    // Negative if garbage was collected meanwhile.
    heap = Math.max(heap, process.memoryUsage().heapUsed - before);
  }
  times.sort((one, other) => one - other);
  return {
    releases: `${count} ${name}`,
    'median (ms)': Number(times[Math.floor(RUNS / 2)].toFixed(2)),
    'slowest (ms)': Number(times[RUNS - 1].toFixed(2)),
    'allocated (MiB)': Number((heap / 1024 / 1024).toFixed(1)),
  };
}

console.table([
  measure('complete', 25, complete),
  measure('complete', 100, complete),
  measure('incomplete', 100, incomplete),
  measure('hostile, longest query', 100, hostile, longest),
  measure('complete', 2000, complete),
]);
