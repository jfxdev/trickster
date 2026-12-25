// Fails when the web UI outgrows its budget. Run after the build. See docs/adr/020-web-ui.md.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const directory = process.argv[2] ?? 'apps/web/dist';
// Compressed with gzip, as the server does it. Everything is needed for the first page.
const BUDGET = { '.js': 95_000, '.css': 6_000 };

if (!existsSync(join(directory, 'index.html'))) {
  console.error(`No web UI in ${directory}. Run "pnpm build" first.`);
  process.exit(1);
}
const files = readdirSync(directory, { recursive: true }).filter((file) => !file.startsWith('.'));
let ok = true;
for (const [type, limit] of Object.entries(BUDGET)) {
  let size = 0;
  let compressed = 0;
  for (const file of files.filter((name) => extname(name) === type)) {
    const content = readFileSync(join(directory, file));
    size += content.length;
    compressed += gzipSync(content, { level: 9 }).length;
  }
  const kb = (bytes) => (bytes / 1000).toFixed(1);
  const fits = compressed > 0 && compressed <= limit;
  ok &&= fits;
  console.log(
    `${type.slice(1).toUpperCase()}: ${kb(size)} kB, ${kb(compressed)} kB compressed of ${kb(limit)} kB ${fits ? 'ok' : 'NOT OK'}`,
  );
}
if (!ok) process.exit(1);
