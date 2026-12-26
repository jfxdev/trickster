// Decides what a run of the release workflow does. No input or output here, so that every order of events can
// be tested. One run releases at most one commit; it starts the next run if there is more to do.
import { compareCalVer, nextCalVer } from './calver.ts';
import type { PackageTarget } from './gate.ts';
import { groupBy } from './group.ts';
import type { Commit, Reservation } from './ledger.ts';
import { sourceTag } from './sources.ts';
import type { Validation } from './validation.ts';

/** After this many failed attempts only a person starts another one. */
export const ATTEMPTS = 3;
const HOUR = 60 * 60 * 1000;
/** A run for a new commit may take this long to appear before it counts as missing. */
const GRACE = HOUR;
/** Commits that could not be released for so long stay unreleased. */
const WINDOW = 30 * 24 * HOUR;
/** How far to look back for the first release, and for versions of packages. */
const LOOKBACK = 50;
/** Validations that one run may start. */
const RESTARTS = 3;

export interface Finding {
  readonly commit: string;
  readonly state:
    | 'ready'
    | 'incomplete'
    | 'waiting for its checks'
    | 'without checks'
    | 'failed its checks'
    | 'held by its own blockers'
    | 'given up'
    | 'too old';
  readonly detail?: string;
}

interface Common {
  readonly now: Date;
  /** Newest first. */
  readonly history: readonly Commit[];
  readonly validation: (commit: string) => Promise<Validation>;
  readonly failures: (commit: string) => Promise<number>;
  /** A commit that a person wants to be tried again. */
  readonly requested?: string | undefined;
}

export interface ImageInput extends Common {
  readonly reservations: readonly Reservation[];
  /** Everything that is called like a version: tags in Git and in the registry. */
  readonly taken: readonly string[];
  /** Versions with a published GitHub release. */
  readonly released: ReadonlySet<string>;
  /** Tags in the registry. */
  readonly tags: ReadonlySet<string>;
  /** Digest behind a tag in the registry. */
  readonly image: (tag: string) => string | undefined;
  readonly blockers: (commit: string) => readonly string[];
}

export interface ImagePlan {
  readonly action: 'none' | 'build' | 'resume';
  readonly commit?: string;
  readonly version?: string;
  /** More commits that could be released right after this one. */
  readonly remaining: number;
  /** Commits whose checks never ran, or were cancelled. */
  readonly validate: readonly string[];
  readonly findings: readonly Finding[];
}

export interface Placed extends Reservation {
  /** Place in the history of main; 0 is the newest commit. */
  readonly place: number;
}

export function place(reservations: readonly Reservation[], history: readonly Commit[]): Placed[] {
  const places = new Map(history.map(({ sha }, index) => [sha, index]));
  return reservations.flatMap((entry) => {
    const found = places.get(entry.commit);
    return found === undefined ? [] : [{ ...entry, place: found }];
  });
}

/** The release that `latest` has to show: the one of the newest commit, not of the highest version. */
export function newestRelease(
  placed: readonly Placed[],
  released: ReadonlySet<string>,
): Placed | undefined {
  return placed
    .filter(({ version }) => released.has(version))
    .sort((a, b) => a.place - b.place || compareCalVer(a.version, b.version))[0];
}

/** One reservation for each commit. A second one can only come from two releases at the same time. */
export function effective(placed: readonly Placed[], released: ReadonlySet<string>): Placed[] {
  return [...groupBy(placed, ({ commit }) => commit).values()].flatMap((entries) => {
    const [first] = entries.sort(
      (a, b) =>
        Number(released.has(b.version)) - Number(released.has(a.version)) ||
        compareCalVer(a.version, b.version),
    );
    return first === undefined ? [] : [first];
  });
}

interface Option {
  readonly commit: string;
  readonly version?: string;
  readonly failures: number;
  readonly place: number;
}

export async function planImage(input: ImageInput): Promise<ImagePlan> {
  const { now, history, released, requested } = input;
  const reservations = effective(place(input.reservations, history), released);
  const reserved = new Map(reservations.map((entry) => [entry.commit, entry]));
  const newest = newestRelease(reservations, released);
  const findings: Finding[] = [];
  const validate: string[] = [];
  const options: Option[] = [];

  const consider = async (commit: string, index: number, version?: string) => {
    const failures = commit === requested ? -1 : await input.failures(commit);
    if (failures >= ATTEMPTS) {
      findings.push({ commit, state: 'given up', detail: `after ${String(failures)} attempts` });
      return false;
    }
    findings.push({
      commit,
      state: version === undefined ? 'ready' : 'incomplete',
      ...(version === undefined ? {} : { detail: version }),
    });
    options.push({ commit, failures, place: index, ...(version === undefined ? {} : { version }) });
    return true;
  };

  // Every commit since the first release is due. Before that, the newest one that can be released is the first.
  const first = Math.max(-1, ...reservations.map((entry) => entry.place));
  const isFirst = first < 0;
  const range = isFirst ? history.slice(0, LOOKBACK) : history.slice(0, first + 1);
  for (const [index, { sha, date }] of range.entries()) {
    const reservation = reserved.get(sha);
    if (reservation !== undefined) {
      const { version, digest, source } = reservation;
      // Also looks after the newest release: its tags, and `latest`, have to be what was published. And no
      // image may be offered without its source code, however old it is.
      const isIntact =
        released.has(version) &&
        (!input.tags.has(version) || input.tags.has(sourceTag(version))) &&
        (reservation !== newest ||
          (['latest', version].every((tag) => input.image(tag) === digest) &&
            input.image(sourceTag(version)) === source));
      if (!isIntact) {
        await consider(sha, index, version);
      }
      continue;
    }
    const blockers = input.blockers(sha);
    if (blockers.length > 0) {
      findings.push({ commit: sha, state: 'held by its own blockers', detail: blockers.join(' ') });
      continue;
    }
    const age = now.getTime() - date.getTime();
    if (age > WINDOW && sha !== requested) {
      findings.push({ commit: sha, state: 'too old' });
      continue;
    }
    const validation = await input.validation(sha);
    if (validation === 'passed') {
      if ((await consider(sha, index)) && isFirst) break;
    } else if (validation === 'missing' && age > GRACE) {
      findings.push({ commit: sha, state: 'without checks' });
      if (validate.length < RESTARTS && (!isFirst || index === 0)) validate.push(sha);
    } else {
      findings.push({
        commit: sha,
        state: validation === 'failed' ? 'failed its checks' : 'waiting for its checks',
      });
    }
  }

  // What failed before must not hold up the rest. Then what has a version already, then the oldest commit.
  const [next] = options.sort(
    (a, b) =>
      a.failures - b.failures ||
      Number(a.version === undefined) - Number(b.version === undefined) ||
      b.place - a.place,
  );
  const rest = { remaining: Math.max(0, options.length - 1), validate, findings };
  if (next === undefined) return { action: 'none', ...rest };
  const { commit, version } = next;
  if (version !== undefined) return { action: 'resume', commit, version, ...rest };
  return { action: 'build', commit, version: nextCalVer(now, input.taken), ...rest };
}

export interface PackageVersion {
  readonly version: string;
  readonly isPrivate: boolean;
}

/** How the last attempt at a commit went. `pending`: it was started, and nobody knows how it ended. */
export type Attempt = 'pending' | 'failure' | 'success';

export interface PackageInput extends Common {
  readonly targets: readonly PackageTarget[];
  readonly manifest: (commit: string, target: PackageTarget) => PackageVersion | undefined;
  /** Published versions; `undefined` if npm does not know the package. */
  readonly published: ReadonlyMap<PackageTarget, ReadonlySet<string> | undefined>;
  readonly blockers: (commit: string, target: PackageTarget) => readonly string[];
  readonly attempt: (commit: string) => Promise<Attempt | undefined>;
}

export interface PackagePlan {
  readonly commit?: string;
  readonly targets: readonly PackageTarget[];
  readonly validate: readonly string[];
}

/** Commits with the same versions whose attempts are looked at. The first ones are those that get published. */
const ATTEMPTED = 10;

/**
 * Commits whose versions npm has, but that were never seen to work from there. That npm has a version only says
 * that the upload arrived.
 */
async function unverified(
  input: PackageInput,
  commits: readonly Commit[],
): Promise<ReadonlySet<string>> {
  const { targets, requested } = input;
  // Both are needed, because the check installs both.
  if (!targets.includes('sdk') || !targets.includes('provider-testing')) return new Set();
  const byVersions = groupBy(commits, ({ sha }) => {
    const versions = targets.map((target) => {
      const manifest = input.manifest(sha, target);
      const isPublished =
        manifest?.isPrivate === false &&
        input.published.get(target)?.has(manifest.version) === true &&
        input.blockers(sha, target).length === 0;
      return isPublished ? manifest.version : undefined;
    });
    return versions.includes(undefined) ? undefined : versions.join(' ');
  });
  const found = new Set<string>();
  for (const [versions, group] of byVersions) {
    if (versions === undefined) continue;
    const open: string[] = [];
    let isVerified = false;
    for (const [index, { sha }] of group.entries()) {
      if (index >= ATTEMPTED && sha !== requested) continue;
      const attempt = await input.attempt(sha);
      isVerified = attempt === 'success';
      if (isVerified) break;
      if (attempt !== undefined || sha === requested) open.push(sha);
    }
    if (!isVerified) for (const sha of open) found.add(sha);
  }
  return found;
}

/**
 * The oldest commit with a version that npm does not have, or that was not verified yet. Packages are only
 * published when their version changes, so most commits have nothing to offer.
 */
export async function planPackages(input: PackageInput): Promise<PackagePlan> {
  const { now, history, requested } = input;
  const validate: string[] = [];
  let best: { commit: string; targets: PackageTarget[]; failures: number } | undefined;
  // What a person asks for comes first, however old it is.
  const commits = [
    ...history.filter(({ sha }) => sha === requested),
    ...history
      .slice(0, LOOKBACK)
      .filter(({ sha }) => sha !== requested)
      .toReversed(),
  ];
  const resumable = await unverified(input, commits);
  for (const { sha, date } of commits) {
    const age = now.getTime() - date.getTime();
    if (age > WINDOW && sha !== requested) continue;
    const targets: PackageTarget[] = resumable.has(sha) ? [...input.targets] : [];
    for (const target of input.targets) {
      const manifest = input.manifest(sha, target);
      const published = input.published.get(target);
      if (manifest === undefined || published === undefined || manifest.isPrivate) continue;
      if (published.has(manifest.version) || input.blockers(sha, target).length > 0) continue;
      // The toolkit asks for the exact version of the SDK next to it, so that one goes first.
      const sdk = input.manifest(sha, 'sdk')?.version;
      const hasSdk =
        target === 'sdk' ||
        targets.includes('sdk') ||
        (sdk !== undefined && input.published.get('sdk')?.has(sdk) === true);
      if (hasSdk) targets.push(target);
    }
    if (targets.length === 0) continue;
    const validation = await input.validation(sha);
    // One is enough: the commits after it mostly have the same versions.
    if (validation === 'missing' && age > GRACE && best === undefined && validate.length === 0) {
      validate.push(sha);
    }
    if (validation !== 'passed') continue;
    const failures = sha === requested ? -1 : await input.failures(sha);
    if (failures >= ATTEMPTS || (best !== undefined && best.failures <= failures)) continue;
    best = { commit: sha, targets, failures };
    if (failures <= 0) break;
  }
  return best === undefined
    ? { targets: [], validate }
    : { commit: best.commit, targets: best.targets, validate };
}
