// Decides whether an official release may be published. Fails closed: anything that cannot be
// confirmed is a blocker. See docs/supply-chain.md.
//   node scripts/release-gate.mjs            lists the blockers of every target
//   node scripts/release-gate.mjs <tag>      fails unless the tag's target is free of blockers
import { appendFileSync, readFileSync } from 'node:fs';

const ACCEPTANCE_ISSUE = 9;
const ENVIRONMENT = 'release';
const TARGETS = {
  image: { prefix: 'v', manifest: 'apps/server/package.json' },
  sdk: { prefix: 'sdk-v', manifest: 'packages/sdk/package.json' },
  'provider-testing': {
    prefix: 'provider-testing-v',
    manifest: 'packages/provider-testing/package.json',
  },
};

const {
  GITHUB_API_URL: api = 'https://api.github.com',
  GITHUB_REPOSITORY: repository = 'jfxdev/trickstarr',
  GITHUB_TOKEN: token,
  GITHUB_OUTPUT: outputs,
} = process.env;
const readJson = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

async function github(path) {
  try {
    const response = await fetch(`${api}/repos/${repository}/${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function sharedBlockers() {
  const [issue, environment] = await Promise.all([
    github(`issues/${ACCEPTANCE_ISSUE}`),
    github(`environments/${ENVIRONMENT}`),
  ]);
  const blockers = [];
  if (issue?.state !== 'closed' || issue.state_reason !== 'completed') {
    blockers.push(`Final acceptance, issue #${ACCEPTANCE_ISSUE}, is not completed.`);
  }
  const rules = environment?.protection_rules ?? [];
  if (!rules.some((rule) => rule.type === 'required_reviewers')) {
    blockers.push(`The "${ENVIRONMENT}" environment does not require a reviewer.`);
  }
  return blockers;
}

function ownBlockers(target) {
  const recorded = readJson('release/blockers.json')[target];
  if (!Array.isArray(recorded)) return [`release/blockers.json has no list for "${target}".`];
  const isPrivate = target !== 'image' && readJson(TARGETS[target].manifest).private === true;
  return [...recorded, ...(isPrivate ? ['The package is still marked private.'] : [])];
}

const tag = process.argv[2];
const target = Object.keys(TARGETS).find(
  (name) => tag === `${TARGETS[name].prefix}${readJson(TARGETS[name].manifest).version}`,
);
if (tag !== undefined && target === undefined) {
  console.error(`"${tag}" does not match the current version of any release target`);
  process.exit(1);
}

const shared = await sharedBlockers();
let blocked = false;
for (const name of target === undefined ? Object.keys(TARGETS) : [target]) {
  const blockers = [...shared, ...ownBlockers(name)];
  blocked ||= blockers.length > 0;
  console.log(`${name}: ${blockers.length === 0 ? 'ready' : 'blocked'}`);
  for (const blocker of blockers) console.log(`  - ${blocker}`);
}
if (target !== undefined) {
  if (blocked) process.exit(1);
  if (outputs) {
    const { version } = readJson(TARGETS[target].manifest);
    appendFileSync(outputs, `target=${target}\nversion=${version}\n`);
  }
}
