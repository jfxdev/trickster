// Downloads the pinned filter lists and keeps only what matches its digest. The lists carry their
// own licenses, which is why they are not part of this repository.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const directory = new URL('../apps/server/assets/filters/', import.meta.url);
const { lists } = JSON.parse(readFileSync(new URL('filters.lock.json', directory), 'utf8'));
mkdirSync(new URL('vendor/', directory), { recursive: true });

for (const { name, url, sha256, license } of lists) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${name}: ${url} answered ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha256').update(content).digest('hex');
  if (digest !== sha256) throw new Error(`${name}: expected ${sha256}, got ${digest}`);
  writeFileSync(new URL(`vendor/${name}`, directory), content);
  console.log(`${name}: ${content.length} bytes, ${license}`);
}
console.log(`Written to ${fileURLToPath(new URL('vendor/', directory))}`);
