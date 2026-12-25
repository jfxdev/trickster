// Fails when a production dependency has a license nobody has reviewed. See docs/licensing.md.
import { execFileSync } from 'node:child_process';

const REVIEWED = new Set([
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  'MPL-2.0',
]);

const found = JSON.parse(
  execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], { encoding: 'utf8' }),
);
const names = (license) => found[license].map((entry) => entry.name).join(', ');
const licenses = Object.keys(found).sort();
if (licenses.length === 0) throw new Error('pnpm listed no licenses');

const unknown = licenses.filter((license) => !REVIEWED.has(license));
for (const license of unknown) console.error(`Not reviewed: ${license} (${names(license)})`);
if (unknown.length > 0) process.exit(1);
console.log(`Licenses: ok (${licenses.join(', ')})`);
