// Leads the locked playwright-core to a browser that is installed already, at the place where it looks for its own.
// Usage: install-browser.mjs <playwright-core> <browsers directory> <executable>
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [library, browsers, executable] = process.argv.slice(2);
const { browsers: known } = JSON.parse(readFileSync(join(library, 'browsers.json'), 'utf8'));
const { revision, browserVersion } = known.find(({ name }) => name === 'chromium-headless-shell');

const directory = join(browsers, `chromium_headless_shell-${revision}`);
const place = join(directory, 'chrome-headless-shell-linux64');
mkdirSync(place, { recursive: true });
symlinkSync(executable, join(place, 'chrome-headless-shell'));
// Playwright only uses a browser that carries this marker.
writeFileSync(join(directory, 'INSTALLATION_COMPLETE'), '');
console.log(`${executable} in place of Chromium ${browserVersion}, revision ${revision}`);
