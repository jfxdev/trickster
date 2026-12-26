// Entry point of the release tools. Needs only Node.js, Git and skopeo, and Docker for `inventory`.
// Node.js 22 before 22.18 needs --experimental-strip-types for it, as in `pnpm check:release`.
//   node scripts/release/cli.ts blockers     what keeps the current commit from being released
//   node scripts/release/cli.ts inventory    what source code belongs to an image
//   node scripts/release/cli.ts source       uploads it, if the registry does not have it
// The other commands belong to .github/workflows/release.yml. See docs/supply-chain.md.
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { COMMANDS, type Context } from './commands.ts';
import { createGitHub } from './github.ts';
import { createImageTools } from './image.ts';
import { createLedger } from './ledger.ts';
import { createNpm } from './packages.ts';
import { createRegistry } from './registry.ts';
import { createReleases } from './releases.ts';
import { download } from './sources.ts';

const command = COMMANDS[process.argv[2] ?? ''];
if (command === undefined) {
  console.error(`Usage: cli.ts <${Object.keys(COMMANDS).join('|')}>`);
  process.exit(2);
}

const { env } = process;
const directory = fileURLToPath(new URL('../..', import.meta.url));
const github = createGitHub({
  repository: env.GITHUB_REPOSITORY ?? 'jfxdev/trickstarr',
  token: env.GITHUB_TOKEN,
  ...(env.GITHUB_API_URL === undefined ? {} : { api: env.GITHUB_API_URL }),
});
const ledger = createLedger({ directory, token: env.GITHUB_TOKEN });
// One on this computer has no certificate. It is for rehearsals.
const image = env.IMAGE ?? 'ghcr.io/jfxdev/trickstarr';
const context: Context = {
  env,
  now: () => new Date(),
  github,
  // What somebody wants to know on their computer is about the files in front of them.
  ledger:
    command === COMMANDS.blockers
      ? { ...ledger, file: (_commit, path) => readFileSync(`${directory}/${path}`, 'utf8') }
      : ledger,
  registry: createRegistry(image, image.startsWith('localhost:')),
  releases: createReleases(github),
  npm: createNpm(),
  images: createImageTools(),
  download,
  log(line) {
    console.log(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  },
  output(name, value) {
    if (value.includes('\n')) throw new Error(`The output "${name}" has more than one line`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  },
  wait: (milliseconds) => wait(milliseconds),
};

try {
  await command(context);
} catch (error) {
  console.error(
    `::error::${error instanceof Error ? error.message.replaceAll('\n', ' ') : 'Failed'}`,
  );
  if (error instanceof Error && error.cause !== undefined) console.error(error.cause);
  process.exit(1);
}
