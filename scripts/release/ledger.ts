// The ledger of releases is the tags of the Git repository. An annotated tag `2026.12.26.1` on a commit says
// that this version belongs to that commit, and to the image and the source code with the digests in its message.
// The remote creates a tag for only one of several writers, and that is what makes an allocation exclusive.
import { execFileSync } from 'node:child_process';
import { parseCalVer } from './calver.ts';

export interface Reservation {
  readonly version: string;
  readonly commit: string;
  /** Digest of the tested image index, which is already in the registry when the tag is created. */
  readonly digest: string;
  /** Digest of the source code of what is in the image. It is in the registry before the image. */
  readonly source: string;
}

export interface Commit {
  readonly sha: string;
  readonly date: Date;
}

export interface Ledger {
  /** Brings main and all tags up to date with the remote. */
  refresh(): void;
  /** What main has pointed to, newest first: its first parents. */
  history(): readonly Commit[];
  /** Valid reservations, and tags that look like versions but are none of ours. */
  read(): { readonly reservations: readonly Reservation[]; readonly foreign: readonly string[] };
  /** `taken` if the version belongs to something else. The same reservation twice is fine. */
  reserve(reservation: Reservation, run: string): 'reserved' | 'taken';
  /** Content of a file in a commit. */
  file(commit: string, path: string): string | undefined;
}

export interface LedgerOptions {
  readonly directory: string;
  readonly remote?: string;
  readonly branch?: string;
  /** For pushing to GitHub. It goes through the environment, so that no process list shows it. */
  readonly token?: string | undefined;
  readonly server?: string;
}

const DIGEST = /^Image-Digest: (sha256:[0-9a-f]{64})$/m;
const SOURCE = /^Source-Digest: (sha256:[0-9a-f]{64})$/m;
const IDENTITY = {
  name: 'github-actions[bot]',
  email: '41898282+github-actions[bot]@users.noreply.github.com',
};

export function createLedger(options: LedgerOptions): Ledger {
  const { directory, remote = 'origin', branch = 'main', token } = options;
  const server = options.server ?? 'https://github.com';
  const tip = `refs/remotes/${remote}/${branch}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: IDENTITY.name,
    GIT_AUTHOR_EMAIL: IDENTITY.email,
    GIT_COMMITTER_NAME: IDENTITY.name,
    GIT_COMMITTER_EMAIL: IDENTITY.email,
    ...(token === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
        }),
  };
  const git = (args: readonly string[], input?: string): string =>
    execFileSync('git', args, {
      cwd: directory,
      env,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input === undefined ? {} : { input }),
    });

  const refresh = (): void => {
    // The remote decides. A local tag that it does not have, or has differently, is worth nothing.
    git([
      'fetch',
      '--quiet',
      '--force',
      '--prune',
      '--no-tags',
      remote,
      `+refs/heads/${branch}:${tip}`,
      '+refs/tags/*:refs/tags/*',
    ]);
  };

  const history = (): readonly Commit[] =>
    git(['log', '--first-parent', '--format=%H %ct', tip])
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [sha = '', seconds] = line.split(' ');
        return { sha, date: new Date(Number(seconds) * 1000) };
      });

  const read: Ledger['read'] = () => {
    const known = new Set(history().map(({ sha }) => sha));
    const reservations: Reservation[] = [];
    const foreign: string[] = [];
    const format = '%(refname:strip=2)%00%(*objectname)%00%(contents)%01';
    for (const entry of git(['for-each-ref', `--format=${format}`, 'refs/tags']).split('\u0001')) {
      const [name = '', commit = '', message = ''] = entry.trimStart().split('\0');
      if (parseCalVer(name) === undefined) continue;
      const digest = DIGEST.exec(message)?.[1];
      const source = SOURCE.exec(message)?.[1];
      if (digest === undefined || source === undefined || !known.has(commit)) foreign.push(name);
      else reservations.push({ version: name, commit, digest, source });
    }
    return { reservations, foreign };
  };

  const same = (left: Reservation) => (right: Reservation) =>
    left.version === right.version &&
    left.commit === right.commit &&
    left.digest === right.digest &&
    left.source === right.source;

  return {
    refresh,
    history,
    read,
    reserve(reservation, run) {
      const { version, commit, digest, source } = reservation;
      if (parseCalVer(version) === undefined) throw new Error(`Not a version: "${version}"`);
      const message = `Trickstarr ${version}\n\nImage-Digest: ${digest}\nSource-Digest: ${source}\nRelease-Run: ${run}\n`;
      const object = git(
        ['hash-object', '-t', 'tag', '-w', '--stdin'],
        tagObject(commit, version, message),
      ).trim();
      let failure: unknown;
      try {
        // An empty expectation means "must not exist yet", which the remote checks while it holds the lock.
        const ref = `refs/tags/${version}`;
        git([
          'push',
          '--quiet',
          '--porcelain',
          `--force-with-lease=${ref}:`,
          remote,
          `${object}:${ref}`,
        ]);
      } catch (error) {
        failure = error;
      }
      // Also after a failure: the answer may have been lost after the remote had accepted the tag.
      refresh();
      const { reservations, foreign } = read();
      if (reservations.some(same(reservation))) return 'reserved';
      if (foreign.includes(version) || reservations.some((entry) => entry.version === version)) {
        return 'taken';
      }
      throw new Error(`The tag ${version} could not be created`, { cause: failure });
    },
    file(commit, path) {
      try {
        return git(['show', `${commit}:${path}`]);
      } catch {
        return undefined;
      }
    },
  };

  function tagObject(commit: string, version: string, message: string): string {
    const time = String(Math.floor(Date.now() / 1000));
    return `object ${commit}\ntype commit\ntag ${version}\ntagger ${IDENTITY.name} <${IDENTITY.email}> ${time} +0000\n\n${message}`;
  }
}
