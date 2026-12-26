// Tells whether the image has Debian's current Chromium. The scan of the image only stops for problems that somebody
// has rated, and most of Chromium's are published before that.
// Usage: node scripts/check-browser.mjs [--strict]    (--strict fails instead of warning)
import { readFileSync } from 'node:fs';

/** An update may be this old before it has to be in the image. */
const GRACE_DAYS = 7;
/** Debian updates Chromium every one or two weeks. After this long, it has probably stopped. */
const SILENCE_DAYS = 45;
const ARCHIVE = 'https://snapshot.debian.org/mr/package/chromium/';
const DAY = 24 * 60 * 60 * 1000;

const strict = process.argv.includes('--strict');
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const pinned = /^ARG CHROMIUM_VERSION=(\S+)$/m.exec(dockerfile)?.[1] ?? '';
const release = /~deb\d+u/.exec(pinned)?.[0];
if (release === undefined) throw new Error(`"${pinned}" is not a Chromium of a Debian release`);

async function ask(path) {
  const response = await fetch(`${ARCHIVE}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Debian's archive answered ${response.status}`);
  return response.json();
}
async function ageInDays(version) {
  const { fileinfo } = await ask(`${encodeURIComponent(version)}/srcfiles?fileinfo=1`);
  const seen = Object.values(fileinfo)
    .flat()
    .filter((file) => file.name.endsWith('.dsc') && !file.archive_name.endsWith('-debug'))
    .map(({ first_seen }) =>
      Date.parse(first_seen.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6Z')),
    );
  if (seen.length === 0) throw new Error(`Debian's archive does not know the age of ${version}`);
  return Math.floor((Date.now() - Math.min(...seen)) / DAY);
}

// Newest first.
const versions = (await ask('')).result
  .map(({ version }) => version)
  .filter((version) => version.includes(release));
const place = versions.indexOf(pinned);
if (place < 0) throw new Error(`Debian's archive has no Chromium ${pinned}`);

const problems = [];
if (place > 0) {
  const missed = await ageInDays(versions[place - 1]);
  if (missed > GRACE_DAYS) problems.push(`has missed an update for ${missed} days`);
}
const silence = await ageInDays(versions[0]);
if (silence > SILENCE_DAYS) problems.push(`has had no update from Debian for ${silence} days`);

const summary = `The image has ${pinned}; Debian has ${versions[0]}, for ${silence} days`;
if (problems.length === 0) {
  console.log(`Browser: ok. ${summary}`);
} else {
  const level = strict ? '::error::' : '::warning::';
  console.log(`${level}The browser ${problems.join(' and ')}. ${summary}`);
  if (strict) process.exit(1);
}
