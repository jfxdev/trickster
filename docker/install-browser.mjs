// Unpacks the pinned headless shell to the place where the locked playwright-core looks for it.
// Usage: install-browser.mjs <playwright-core> <archive> <browsers directory> <version>
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [library, archive, browsers, version] = process.argv.slice(2);
const { browsers: known } = JSON.parse(readFileSync(join(library, 'browsers.json'), 'utf8'));
const shell = known.find((browser) => browser.name === 'chromium-headless-shell');

if (shell?.browserVersion !== version) {
  throw new Error(
    `playwright-core drives Chromium ${shell?.browserVersion}, but the Dockerfile pins ${version}. ` +
      'Update CHROMIUM_VERSION and both archive digests; see docs/supply-chain.md.',
  );
}

const directory = join(browsers, `chromium_headless_shell-${shell.revision}`);
mkdirSync(directory, { recursive: true });
execFileSync('unzip', ['-q', archive, '-d', directory]);
// Playwright only uses a browser that carries this marker.
writeFileSync(join(directory, 'INSTALLATION_COMPLETE'), '');
console.log(`Chromium headless shell ${version}, revision ${shell.revision}`);
