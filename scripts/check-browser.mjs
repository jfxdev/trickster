// Compares the pinned Chromium with Chrome's stable channel. Package scanners do not see the browser.
// Usage: node scripts/check-browser.mjs [--strict]    (--strict fails instead of warning)
import { readFileSync } from 'node:fs';

// Playwright follows Chrome's milestones with some delay, and never ships their later patches.
const GRACE_DAYS = 14;
const HISTORY = 'https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable';

const strict = process.argv.includes('--strict');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const major = (version) => Number(version.split('.')[0]);

const library = 'apps/server/node_modules/playwright-core';
const { version: playwright } = JSON.parse(read(`${library}/package.json`));
const pinned = JSON.parse(read(`${library}/browsers.json`)).browsers.find(
  (browser) => browser.name === 'chromium-headless-shell',
).browserVersion;

const inImage = /^ARG CHROMIUM_VERSION=(\S+)$/m.exec(read('Dockerfile'))?.[1];
if (inImage !== pinned) {
  console.error(`The Dockerfile pins Chromium ${inImage}, but playwright-core drives ${pinned}`);
  process.exit(1);
}

const response = await fetch(
  `${HISTORY}/versions/all/releases?filter=fraction=1&order_by=starttime%20desc&page_size=100`,
  { signal: AbortSignal.timeout(30_000) },
);
if (!response.ok) throw new Error(`Chrome version history answered ${response.status}`);
const { releases } = await response.json();
const cutoff = Date.now() - GRACE_DAYS * 24 * 60 * 60 * 1000;
const required = releases.find((release) => Date.parse(release.serving.startTime) <= cutoff);
if (required === undefined) throw new Error('Chrome version history has no release that old');

const summary =
  `playwright-core ${playwright} pins Chromium ${pinned}; ` +
  `Chrome stable is ${releases[0].version}, and was ${required.version} ${GRACE_DAYS} days ago`;
if (major(pinned) >= major(required.version)) {
  console.log(`Browser: ok. ${summary}`);
} else {
  console.log(
    `${strict ? '::error::' : '::warning::'}The browser misses security fixes. ${summary}`,
  );
  if (strict) process.exit(1);
}
