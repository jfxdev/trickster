// The steps of release.yml. Everything outside comes in through the context, so tests can replace it.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mergeBlockers,
  recordedBlockers,
  repositoryBlockers,
  TARGETS,
  type Blockers,
  type PackageTarget,
  type Target,
} from './gate.ts';
import type { GitHubClient } from './github.ts';
import type { ImageTools } from './image.ts';
import type { Commit, Ledger } from './ledger.ts';
import { PACKAGES, publishPackages, type Npm } from './packages.ts';
import {
  planImage,
  planPackages,
  type Attempt,
  type ImagePlan,
  type PackageVersion,
} from './plan.ts';
import { completeRelease, reserveImage } from './publish.ts';
import type { Registry } from './registry.ts';
import type { Releases } from './releases.ts';
import {
  assemble,
  checkAgainstSbom,
  describeArtifact,
  listSources,
  parseSourceList,
  serialize,
  type Download,
  type RecordedSource,
} from './sources.ts';
import { readValidations, WORKFLOW } from './validation.ts';

export interface Context {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
  readonly github: GitHubClient;
  readonly ledger: Ledger;
  readonly registry: Registry;
  readonly releases: Releases;
  readonly npm: Npm;
  readonly images: ImageTools;
  readonly download: Download;
  readonly log: (line: string) => void;
  readonly output: (name: string, value: string) => void;
  readonly wait: (milliseconds: number) => Promise<void>;
}

const PACKAGE_TARGETS = ['sdk', 'provider-testing'] as const satisfies readonly PackageTarget[];
/** Where attempts are counted: commit statuses last, and everybody can see them. */
const STATUS = { image: 'release/image', packages: 'release/packages' } as const;

function required(context: Context, name: string): string {
  const value = context.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

function commitOf(text: string): string {
  if (!/^[0-9a-f]{40}$/.test(text)) throw new Error('A commit has to be its full SHA');
  return text;
}

function packageVersion(
  ledger: Pick<Ledger, 'file'>,
  commit: string,
  target: PackageTarget,
): PackageVersion | undefined {
  const text = ledger.file(commit, `packages/${target}/package.json`);
  if (text === undefined) return undefined;
  const {
    name,
    version,
    private: isPrivate,
  } = JSON.parse(text) as {
    name: string;
    version: string;
    private?: boolean;
  };
  // Under its former name a package was never meant for npm.
  return name === PACKAGES[target] ? { version, isPrivate: isPrivate === true } : undefined;
}

async function publishedPackages(
  npm: Npm,
): Promise<ReadonlyMap<PackageTarget, ReadonlySet<string> | undefined>> {
  const entries = PACKAGE_TARGETS.map(async (target) => {
    const versions = await npm.versions(PACKAGES[target]);
    return [target, versions === undefined ? undefined : new Set(versions.keys())] as const;
  });
  return new Map(await Promise.all(entries));
}

/** What keeps a package from being published besides its recorded blockers. */
function packageBlockers(
  ledger: Pick<Ledger, 'file'>,
  commit: string,
  published: ReadonlyMap<PackageTarget, ReadonlySet<string> | undefined>,
): Blockers {
  const of = (target: PackageTarget): string[] => [
    ...(packageVersion(ledger, commit, target)?.isPrivate === false
      ? []
      : ['The package is marked private.']),
    ...(published.get(target) === undefined
      ? [
          'npm does not know the package yet, so it cannot trust this workflow. See docs/supply-chain.md.',
        ]
      : []),
  ];
  return { image: [], sdk: of('sdk'), 'provider-testing': of('provider-testing') };
}

function logBlockers(log: Context['log'], blockers: Blockers): void {
  log('### What is in the way');
  for (const target of TARGETS) {
    log(`- **${target}**: ${blockers[target].length === 0 ? 'nothing' : 'blocked'}`);
    for (const blocker of blockers[target]) log(`  - ${blocker}`);
  }
}

/** Lists the blockers of the working tree. Decides nothing. */
export async function listBlockers(context: Context): Promise<Blockers> {
  const { ledger } = context;
  const published = await publishedPackages(context.npm);
  const blockers = mergeBlockers(
    await repositoryBlockers(context.github),
    recordedBlockers(ledger, 'HEAD'),
    packageBlockers(ledger, 'HEAD', published),
  );
  logBlockers(context.log, blockers);
  return blockers;
}

interface Attempts {
  readonly failures: (commit: string) => Promise<number>;
  readonly attempt: (commit: string) => Promise<Attempt | undefined>;
}

function readAttempts(github: GitHubClient, target: keyof typeof STATUS): Attempts {
  const known = new Map<string, Promise<(string | undefined)[]>>();
  /** Newest first. */
  const states = (commit: string) => {
    const found =
      known.get(commit) ??
      github
        .list(`commits/${commit}/statuses`)
        .then((statuses) =>
          (statuses as { context?: string; state?: string }[])
            .filter(({ context }) => context === STATUS[target])
            .map(({ state }) => state),
        );
    known.set(commit, found);
    return found;
  };
  return {
    failures: async (commit) =>
      (await states(commit)).filter((state) => state === 'failure').length,
    attempt: async (commit) => (await states(commit))[0] as Attempt | undefined,
  };
}

function logPlan(log: Context['log'], plan: ImagePlan): void {
  log('');
  log('### Commits without a complete release');
  if (plan.findings.length === 0) log('None.');
  for (const { commit, state, detail } of plan.findings) {
    log(`- \`${commit.slice(0, 12)}\` ${state}${detail === undefined ? '' : `: ${detail}`}`);
  }
}

/** Chooses what this run does. */
export async function plan(context: Context): Promise<void> {
  const { github, ledger, registry, releases, npm, log, output, env } = context;
  const requested = env.REQUESTED_COMMIT ? commitOf(env.REQUESTED_COMMIT) : undefined;
  const now = context.now();
  ledger.refresh();
  const history: readonly Commit[] = ledger.history();
  const tip = history[0]?.sha;
  if (tip === undefined) throw new Error('main has no commits');
  if (requested !== undefined && !history.some(({ sha }) => sha === requested)) {
    throw new Error(`${requested} is not part of the history of main`);
  }

  const published = await publishedPackages(npm);
  const general = mergeBlockers(
    await repositoryBlockers(github),
    // Also for older commits: a problem that is found later holds back everything that is not out yet.
    recordedBlockers(ledger, tip),
    packageBlockers(ledger, tip, published),
  );
  logBlockers(log, general);
  const isOpen = (target: Target) => general[target].length === 0;
  const validation = TARGETS.some(isOpen)
    ? await readValidations(github)
    : () => Promise.resolve('running' as const);

  let image: ImagePlan = { action: 'none', remaining: 0, validate: [], findings: [] };
  if (isOpen('image')) {
    const { reservations, foreign } = ledger.read();
    for (const tag of foreign)
      log(`- The tag ${tag} was not made by a release. Its number is skipped.`);
    // Before the first release there is no image, and the registry answers as if it were a secret one.
    const isNew = reservations.length === 0;
    let tags: readonly string[] = [];
    try {
      tags = registry.tags();
    } catch (error) {
      if (!isNew) throw error;
    }
    image = await planImage({
      now,
      history,
      reservations,
      requested,
      tags: new Set(tags),
      taken: [...reservations.map(({ version }) => version), ...foreign, ...tags],
      released: await releases.published(),
      image: (tag) => registry.digest(tag),
      blockers: (commit) => recordedBlockers(ledger, commit).image,
      validation,
      failures: readAttempts(github, 'image').failures,
    });
    logPlan(log, image);
  }

  const packages = await planPackages({
    now,
    history,
    requested,
    targets: PACKAGE_TARGETS.filter(isOpen),
    manifest: (commit, target) => packageVersion(ledger, commit, target),
    published,
    blockers: (commit, target) => recordedBlockers(ledger, commit)[target],
    validation,
    ...readAttempts(github, 'packages'),
  });

  log('');
  log('### This run');
  const { action, commit = '', version = '' } = image;
  log(
    action === 'none'
      ? '- Application: nothing to do'
      : `- Application: ${action} ${version} of ${commit}`,
  );
  log(
    packages.commit === undefined
      ? '- Packages: nothing to do'
      : `- Packages: ${packages.targets.join(', ')} of ${packages.commit}`,
  );
  output('action', action);
  output('commit', commit);
  output('version', version);
  output('planned-at', now.toISOString());
  output('remaining', String(image.remaining));
  // The packages ask for themselves: a blocked image looks at no checks at all.
  output('validate', [...new Set([...image.validate, ...packages.validate])].join(' '));
  output('packages', packages.targets.join(' '));
  output('packages-commit', packages.commit ?? '');
}

/**
 * Lists the source code of an image, in a file that goes with it. Publishes nothing and needs no permission, so it runs
 * for every change: an image whose source cannot be found is not accepted.
 */
export function inventory(context: Context): void {
  const { images, log } = context;
  const image = required(context, 'LOCAL_IMAGE');
  const recorded = JSON.parse(
    readFileSync(required(context, 'NPM_SOURCES'), 'utf8'),
  ) as readonly RecordedSource[];
  const sources = listSources(images.inventory(image), images.sourceIndexes(image), recorded);
  checkAgainstSbom(sources, images.sbom(required(context, 'ARCHIVE')));
  const text = serialize(sources);
  parseSourceList(text);
  writeFileSync(required(context, 'SOURCES'), text);
  const size = sources.files.reduce((sum, file) => sum + file.size, 0);
  log(
    `Source code: ${String(sources.debian.length)} Debian packages and ${String(sources.npm.length)} repositories, ` +
      `${String(sources.files.length)} files, ${String(Math.round(size / 1e6))} MB, \`${describeArtifact(sources).digest}\``,
  );
}

/** Makes sure that the registry has the source code of an image, before it has the image. */
export async function source(context: Context): Promise<void> {
  const { registry, log } = context;
  const sources = parseSourceList(readFileSync(required(context, 'SOURCES'), 'utf8'));
  const artifact = describeArtifact(sources);
  const { digest } = artifact;
  let isThere = false;
  try {
    isThere = registry.digest(digest) === digest;
  } catch {
    // So it answers before the first release, when it knows nothing of the package. If it is really out of order,
    // the upload fails.
  }
  if (!isThere) {
    const directory = required(context, 'LAYOUT');
    await assemble(sources, artifact, directory, { load: context.download, wait: context.wait });
    registry.pushLayout(directory, digest);
    if (registry.digest(digest) !== digest) {
      throw new Error('The registry does not have the source code that was uploaded');
    }
  }
  log(`The source code is ${digest}${isThere ? ', which was there already' : ''}`);
  context.output('digest', digest);
}

/** Uploads the tested archive and ties it to the version. */
export function reserve(context: Context): void {
  const { ledger, registry, log, output } = context;
  const version = required(context, 'VERSION');
  const digest = reserveImage(
    { ledger, registry },
    {
      version,
      commit: commitOf(required(context, 'COMMIT')),
      plannedAt: new Date(required(context, 'PLANNED_AT')),
      now: context.now(),
      archive: required(context, 'ARCHIVE'),
      source: required(context, 'SOURCE_DIGEST'),
      run: required(context, 'RUN_URL'),
    },
  );
  log(`${version} is ${digest}`);
  output('digest', digest);
  output('source', required(context, 'SOURCE_DIGEST'));
}

/** Finds the digest of a version whose release was interrupted. */
export function lookup(context: Context): void {
  const version = required(context, 'VERSION');
  context.ledger.refresh();
  const found = context.ledger.read().reservations.find((entry) => entry.version === version);
  if (found === undefined) throw new Error(`${version} is not reserved`);
  context.output('digest', found.digest);
  context.output('source', found.source);
}

export async function complete(context: Context): Promise<void> {
  const { ledger, registry, releases, log } = context;
  const version = required(context, 'VERSION');
  const commit = commitOf(required(context, 'COMMIT'));
  const directory = required(context, 'ASSETS');
  mkdirSync(directory, { recursive: true });
  const { latest } = await completeRelease(
    { ledger, registry, releases },
    {
      version,
      image: required(context, 'IMAGE'),
      repository: required(context, 'GITHUB_REPOSITORY'),
      sdk: packageVersion(ledger, commit, 'sdk')?.version ?? 'unknown',
      assets: readdirSync(directory)
        .sort()
        .map((name) => ({ name, content: readFileSync(join(directory, name)) })),
    },
  );
  log(
    `Released ${version}${latest ? ', which is the latest' : '. A newer commit stays the latest'}`,
  );
}

export async function publishToNpm(context: Context): Promise<void> {
  const names = required(context, 'PACKAGES').split(' ');
  // From here on npm may have the packages, whatever happens to this run. Only `conclude` says how it ended.
  await context.github.send('POST', `statuses/${commitOf(required(context, 'COMMIT'))}`, {
    context: STATUS.packages,
    state: 'pending',
    target_url: required(context, 'RUN_URL'),
    description: 'Being published, and not verified yet.',
  });
  await publishPackages({
    npm: context.npm,
    directory: required(context, 'DIRECTORY'),
    targets: PACKAGE_TARGETS.filter((target) => names.includes(target)),
    log: context.log,
    wait: context.wait,
  });
}

interface Outcome {
  readonly commit: string;
  readonly results: readonly string[];
}

function outcomeOf(text: string): 'success' | 'failure' | undefined {
  const { commit, results } = JSON.parse(text) as Outcome;
  if (commit === '') return undefined;
  // GitHub cancels a job that takes too long. If that did not count, a commit whose image never gets ready
  // would be tried forever, and none after it. Skipped goes with a failure or a resumption.
  if (results.includes('failure') || results.includes('cancelled')) return 'failure';
  return results.includes('success') ? 'success' : undefined;
}

/** Writes down how it went, and starts what is left to do. */
export async function conclude(context: Context): Promise<void> {
  const { github, log } = context;
  const outcomes = {
    image: required(context, 'IMAGE_OUTCOME'),
    packages: required(context, 'PACKAGES_OUTCOME'),
  };
  let worked = false;
  for (const target of ['image', 'packages'] as const) {
    const state = outcomeOf(outcomes[target]);
    if (state === undefined) continue;
    worked ||= state === 'success';
    const { commit } = JSON.parse(outcomes[target]) as Outcome;
    await github.send('POST', `statuses/${commitOf(commit)}`, {
      context: STATUS[target],
      state,
      target_url: required(context, 'RUN_URL'),
      description:
        state === 'success' ? 'Published' : 'Not published. Tried again up to three times.',
    });
    log(`${target}: ${state} for ${commit}`);
  }
  const dispatch = (workflow: string, inputs: Record<string, string>) =>
    github.send('POST', `actions/workflows/${workflow}/dispatches`, { ref: 'main', inputs });
  for (const commit of (context.env.VALIDATE ?? '').split(' ').filter((entry) => entry !== '')) {
    await dispatch(WORKFLOW, { commit: commitOf(commit) });
    log(`Started the missing checks of ${commit}`);
  }
  // A failure alone waits for the schedule, so that it is not repeated at once.
  if (worked || Number(context.env.REMAINING ?? 0) > 0) {
    await dispatch('release.yml', {});
    log('Started another run for what may be left');
  }
}

export const COMMANDS: Readonly<Record<string, (context: Context) => unknown>> = {
  blockers: listBlockers,
  inventory,
  plan,
  source,
  reserve,
  lookup,
  complete,
  npm: publishToNpm,
  conclude,
};
