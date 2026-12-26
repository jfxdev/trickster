// A small world for the release tools: a real Git remote, and a registry, GitHub and npm that keep what
// they get in memory. Everything can fail once, wherever a test wants it to.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { COMMANDS, type Context } from '../../scripts/release/commands.ts';
import type { GitHubClient } from '../../scripts/release/github.ts';
import { createLedger, type Ledger } from '../../scripts/release/ledger.ts';
import type { Npm, PublishedVersion } from '../../scripts/release/packages.ts';
import type { ImageLabels, Registry } from '../../scripts/release/registry.ts';
import { createReleases } from '../../scripts/release/releases.ts';
import type { SourceList } from '../../scripts/release/sources.ts';

export const DAY = 24 * 60 * 60 * 1000;
export const NOON = new Date('2026-12-26T12:00:00Z');
const digestOf = (text: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Source code with one file of this content. */
export function sourcesOf(content: string): SourceList {
  const name = 'tini_0.19.0-3.dsc';
  const base = 'https://snapshot.debian.org/archive/debian/20261226T000000Z/pool/main/t/tini';
  return {
    schemaVersion: 1,
    debian: [
      {
        source: 'tini',
        version: '0.19.0-3',
        binaries: ['tini 0.19.0-3+b8 amd64'],
        builtInto: [],
        files: [name],
      },
    ],
    npm: [],
    files: [
      {
        name,
        sha256: digestOf(content).slice('sha256:'.length),
        size: Buffer.byteLength(content),
        url: `${base}/${name}`,
      },
    ],
  };
}

type Json = Record<string, unknown>;
interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  body: string;
  assets: string[];
  make_latest?: string;
  upload_url: string;
}

export interface World {
  now: Date;
  readonly ledger: Ledger;
  readonly registry: Registry;
  readonly github: GitHubClient;
  readonly npm: Npm;
  /** What the registry holds, by tag. */
  readonly images: Map<string, string>;
  readonly releases: Release[];
  readonly packages: Map<string, Map<string, PublishedVersion>>;
  readonly npmTags: string[];
  readonly runs: Json[];
  readonly jobs: Map<number, Json[]>;
  readonly statuses: { sha: string; context: string; state: string }[];
  readonly dispatched: { workflow: string; inputs: Json }[];
  /** Answers of GitHub for settings. */
  readonly settings: Map<string, unknown>;
  /** Names of operations that fail the next time. */
  readonly failing: Set<string>;
  /** Everything that was done to the registry and downloaded, in order. */
  readonly actions: string[];
  /** What the source code of the images from now on consists of. */
  sourceCode: string;
  /** Deletes an image or source code from the registry, with all its tags. */
  lose(digest: string): void;
  readonly lines: string[];
  readonly env: Record<string, string>;
  /** Adds a commit to main, by default one that has passed its checks. */
  commit(options?: {
    files?: Record<string, unknown>;
    checks?: 'success' | 'failure' | 'cancelled' | 'running' | 'none';
    date?: Date;
  }): string;
  checks(sha: string, conclusion: string): void;
  /** A second clone, for whoever does the same at the same time. */
  clone(): Ledger;
  git(...args: string[]): string;
  build(version: string, commit: string): string;
  run(command: string, env?: Record<string, string>): Promise<Record<string, string>>;
  /** The job of release.yml that uploads the source code. Returns its digest. */
  source(): Promise<string>;
  /** A whole run of release.yml. Returns what it had planned. */
  release(options?: {
    image?: 'success' | 'failure' | 'cancelled';
    requested?: string;
  }): Promise<Record<string, string>>;
  dispose(): void;
}

export const MANIFESTS = (version: string, isPrivate = false) => ({
  'packages/sdk/package.json': { name: '@trickstarr/sdk', version, private: isPrivate },
  'packages/provider-testing/package.json': {
    name: '@trickstarr/provider-testing',
    version,
    private: isPrivate,
  },
});
export const NO_BLOCKERS = { image: [], sdk: [], 'provider-testing': [] };

export function createWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'trickstarr-release-'));
  const origin = join(root, 'origin.git');
  const author = join(root, 'author');
  const identity = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const gitIn = (cwd: string, args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...identity,
        GIT_AUTHOR_NAME: 'A',
        GIT_AUTHOR_EMAIL: 'a@example.org',
        GIT_COMMITTER_NAME: 'A',
        GIT_COMMITTER_EMAIL: 'a@example.org',
        ...env,
      },
    }).trim();
  gitIn(root, ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  gitIn(root, ['clone', '--quiet', origin, author]);
  gitIn(author, ['checkout', '--quiet', '-B', 'main']);
  let clones = 0;
  const clone = () => {
    const directory = join(root, `clone-${String((clones += 1))}`);
    gitIn(root, ['clone', '--quiet', origin, directory]);
    return createLedger({ directory });
  };

  const world = {
    now: NOON,
    images: new Map<string, string>(),
    releases: [] as Release[],
    packages: new Map<string, Map<string, PublishedVersion>>(),
    npmTags: [] as string[],
    runs: [] as Json[],
    jobs: new Map<number, Json[]>(),
    statuses: [] as World['statuses'],
    dispatched: [] as World['dispatched'],
    failing: new Set<string>(),
    actions: [] as string[],
    sourceCode: 'The first source',
    lines: [] as string[],
    env: {
      IMAGE: 'ghcr.io/jfxdev/trickstarr',
      GITHUB_REPOSITORY: 'jfxdev/trickstarr',
      RUN_URL: 'https://github.com/jfxdev/trickstarr/actions/runs/1',
      ASSETS: join(root, 'assets'),
    } as Record<string, string>,
    settings: new Map<string, unknown>([
      ['issues/9', { state: 'closed', state_reason: 'completed' }],
      ['branches/main', { protected: true }],
      [
        'environments/release',
        {
          protection_rules: [],
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        },
      ],
      ['environments/release/deployment-branch-policies', [{ name: 'main', type: 'branch' }]],
      ['rulesets?includes_parents=true', [{ id: 7, target: 'tag', enforcement: 'active' }]],
      [
        'rulesets/7',
        {
          rules: [{ type: 'update' }, { type: 'deletion' }],
          conditions: { ref_name: { include: ['refs/tags/[0-9]*'], exclude: [] } },
        },
      ],
    ]),
  };
  const attempt = (name: string) => {
    if (world.failing.delete(name)) throw new Error(`${name} failed`);
  };

  // Registry
  const blobs = new Map<string, ImageLabels>();
  const configs = new Map<string, string>();
  const archives = new Map<string, { digest: string; labels: ImageLabels }>();
  const registry: Registry = {
    digest: (reference) =>
      reference.startsWith('sha256:')
        ? blobs.has(reference)
          ? reference
          : undefined
        : world.images.get(reference),
    tags: () => {
      attempt('registry.tags');
      return [...world.images.keys()];
    },
    labels: (digest) => blobs.get(digest) ?? {},
    archive: (path) => {
      const archive = archives.get(path);
      if (archive === undefined) throw new Error(`No archive ${path}`);
      return archive;
    },
    push(path, digest) {
      attempt('registry.push');
      world.actions.push('push image');
      blobs.set(digest, archives.get(path)?.labels ?? {});
    },
    pushLayout(directory, digest) {
      attempt('registry.pushLayout');
      // Like a real one, it takes only what is complete and has the right content.
      const blob = (name: string) => {
        const content = readFileSync(join(directory, 'blobs', name.replace(':', '/')));
        if (digestOf(content) !== name) throw new Error(`${name} has other content`);
        return content.toString();
      };
      const manifest = JSON.parse(blob(digest)) as {
        config: { digest: string };
        layers: { digest: string }[];
      };
      for (const layer of manifest.layers) blob(layer.digest);
      world.actions.push('push source');
      configs.set(digest, blob(manifest.config.digest));
      blobs.set(digest, {});
    },
    config: (digest) => configs.get(digest) ?? '',
    tag(digest, tag) {
      const operation = tag === 'latest' ? 'latest' : tag.endsWith('-source') ? 'sourceTag' : 'tag';
      attempt(`registry.${operation}`);
      if (!blobs.has(digest)) throw new Error(`No ${digest}`);
      world.actions.push(`tag ${tag}`);
      world.images.set(tag, digest);
    },
  };
  const build = (version: string, commit: string) => {
    const path = `${version}-${commit}-${String(archives.size)}.tar`;
    archives.set(path, { digest: digestOf(path), labels: { version, revision: commit } });
    return path;
  };

  // GitHub
  let releaseIds = 0;
  const list = (path: string): unknown => {
    if (path.startsWith('actions/workflows/candidate.yml/runs')) return world.runs;
    if (path === 'releases') return world.releases;
    const jobs = /^actions\/runs\/(\d+)\/jobs$/.exec(path)?.[1];
    if (jobs !== undefined) return world.jobs.get(Number(jobs)) ?? [];
    const statuses = /^commits\/(\w+)\/statuses$/.exec(path)?.[1];
    if (statuses !== undefined) return world.statuses.filter(({ sha }) => sha === statuses);
    return world.settings.get(path);
  };
  const github: GitHubClient = {
    get: (path) => Promise.resolve(world.settings.get(path)),
    list(path) {
      const found = list(path);
      return Array.isArray(found)
        ? Promise.resolve(found)
        : Promise.reject(new Error(`No ${path}`));
    },
    send(method, path, body) {
      try {
        attempt(`${method} ${path.replace(/\/\d+$/, '')}`);
      } catch (error) {
        return Promise.reject(error as Error);
      }
      const input = (body ?? {}) as Json;
      const status = /^statuses\/(\w+)$/.exec(path)?.[1];
      const workflow = /^actions\/workflows\/(.+)\/dispatches$/.exec(path)?.[1];
      const id = Number(/^releases\/(\d+)$/.exec(path)?.[1]);
      if (status !== undefined) {
        // GitHub lists the newest one first.
        world.statuses.unshift({
          sha: status,
          context: String(input.context),
          state: String(input.state),
        });
      } else if (workflow !== undefined) {
        world.dispatched.push({ workflow, inputs: input.inputs as Json });
      } else if (path === 'releases/generate-notes') {
        return Promise.resolve({
          body: `Changes since ${JSON.stringify(input.previous_tag_name ?? 'the start')}`,
        });
      } else if (path === 'releases') {
        releaseIds += 1;
        const release = {
          ...(input as unknown as Release),
          id: releaseIds,
          assets: [],
          upload_url: `https://uploads.example/${String(releaseIds)}{?name}`,
        };
        world.releases.push(release);
        return Promise.resolve(release);
      } else if (method === 'DELETE') {
        world.releases.splice(
          world.releases.findIndex((entry) => entry.id === id),
          1,
        );
      } else {
        Object.assign(world.releases.find((entry) => entry.id === id) ?? {}, input);
      }
      return Promise.resolve(undefined);
    },
    upload(url, name) {
      try {
        attempt('upload');
      } catch (error) {
        return Promise.reject(error as Error);
      }
      const id = Number(/\/(\d+)\{/.exec(url)?.[1]);
      world.releases.find((entry) => entry.id === id)?.assets.push(name);
      return Promise.resolve();
    },
  };

  // npm
  const npm: Npm = {
    versions: (name) => Promise.resolve(world.packages.get(name)),
    publish: () => {
      throw new Error('Use the npm of packages.test.ts');
    },
  };

  const ledger = clone();
  let runs = 0;
  const checks = (sha: string, conclusion: string) => {
    runs += 1;
    const isRunning = conclusion === 'running';
    world.runs.unshift({
      id: runs,
      path: '.github/workflows/candidate.yml',
      event: 'push',
      head_branch: 'main',
      head_sha: sha,
      display_title: `Candidate ${sha}`,
      status: isRunning ? 'in_progress' : 'completed',
      conclusion: isRunning ? null : conclusion,
    });
  };
  let commits = 0;
  const commit: World['commit'] = (options = {}) => {
    commits += 1;
    const files = {
      'counter.txt': commits,
      ...(commits === 1 ? { 'release/blockers.json': NO_BLOCKERS, ...MANIFESTS('0.2.0') } : {}),
      ...options.files,
    };
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(author, name)), { recursive: true });
      writeFileSync(join(author, name), JSON.stringify(content));
    }
    const date = (options.date ?? new Date(world.now.getTime() - 60_000)).toISOString();
    gitIn(author, ['add', '.']);
    gitIn(author, ['commit', '--quiet', '-m', `Change ${String(commits)}`], {
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
    gitIn(author, ['push', '--quiet', 'origin', 'main']);
    const sha = gitIn(author, ['rev-parse', 'HEAD']);
    const result = options.checks ?? 'success';
    if (result !== 'none') checks(sha, result);
    return sha;
  };

  const run: World['run'] = async (command, env = {}) => {
    const outputs: Record<string, string> = {};
    const context: Context = {
      env: { ...world.env, ...env },
      now: () => world.now,
      github,
      // The command line reads the files of whoever runs it.
      ledger:
        command === 'blockers'
          ? { ...ledger, file: (_commit, path) => ledger.file('origin/main', path) }
          : ledger,
      registry,
      releases: createReleases(github),
      npm,
      images: {
        inventory: () => {
          throw new Error('See sources.test.ts');
        },
        sourceIndexes: () => '',
        sbom: () => ({}),
      },
      download() {
        try {
          attempt('download');
        } catch (error) {
          return Promise.reject(error as Error);
        }
        world.actions.push('download');
        return Promise.resolve(
          // A stream, as far as anybody can tell.
          (async function* () {
            yield await Promise.resolve(Buffer.from(world.sourceCode));
          })(),
        );
      },
      log: (line) => world.lines.push(line),
      output: (name, value) => {
        outputs[name] = value;
      },
      wait: () => Promise.resolve(),
    };
    await COMMANDS[command]?.(context);
    return outputs;
  };

  let layouts = 0;
  const source: World['source'] = async () => {
    const path = join(root, 'sources.json');
    writeFileSync(path, JSON.stringify(sourcesOf(world.sourceCode)));
    // Every run has a computer of its own, so nothing is left of the one before.
    const LAYOUT = join(root, `layout-${String((layouts += 1))}`);
    return (await run('source', { SOURCES: path, LAYOUT })).digest ?? '';
  };

  const release: World['release'] = async ({ image = 'success', requested = '' } = {}) => {
    const plan = await run('plan', { REQUESTED_COMMIT: requested });
    const { action = '', version = '', commit: sha = '' } = plan;
    const results: string[] = [];
    if (action === 'build') results.push(image);
    if (action === 'resume' || (action === 'build' && image === 'success')) {
      try {
        if (action === 'build') {
          await run('reserve', {
            VERSION: version,
            COMMIT: sha,
            PLANNED_AT: plan['planned-at'] ?? '',
            ARCHIVE: build(version, sha),
            SOURCE_DIGEST: await source(),
          });
        } else {
          await run('lookup', { VERSION: version });
        }
        await run('complete', { VERSION: version, COMMIT: sha });
        results.push('success');
      } catch {
        results.push('failure');
      }
    }
    await run('conclude', {
      IMAGE_OUTCOME: JSON.stringify({ commit: sha, results }),
      PACKAGES_OUTCOME: JSON.stringify({ commit: '', results: [] }),
      REMAINING: plan.remaining ?? '',
      VALIDATE: plan.validate ?? '',
    });
    return { ...plan, result: results.at(-1) ?? 'none' };
  };

  // The object itself, so that a test can move the clock.
  return Object.assign(world, {
    ledger,
    registry,
    github,
    npm,
    commit,
    checks,
    clone,
    git: (...args: string[]) => gitIn(author, args),
    build,
    run,
    source,
    lose(digest: string) {
      blobs.delete(digest);
      for (const [tag, content] of world.images) if (content === digest) world.images.delete(tag);
    },
    release,
    dispose: () => {
      rmSync(root, { recursive: true, force: true });
    },
  });
}
