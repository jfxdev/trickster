import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(repository, path), 'utf8');
const workflows = readdirSync(join(repository, '.github/workflows')).map(
  (name) => [name, read(`.github/workflows/${name}`)] as const,
);

describe('workflows', () => {
  it.each(workflows)('%s pins every action to a commit', (_name, text) => {
    const uses = [...text.matchAll(/uses: (.+)/g)].map(([, reference]) => reference);
    expect(uses.length).toBeGreaterThan(0);
    for (const reference of uses) {
      expect(reference).toMatch(/^(\.\/\.github\/|[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$)/);
    }
  });

  it.each(workflows)('%s grants nothing beyond reading by default', (_name, text) => {
    expect(text).toMatch(/^permissions:( \{\}|\n {2}contents: read\n(?! {2}\w))/m);
    expect(text).not.toContain('pull_request_target');
    if (!text.startsWith('name: Release\n')) expect(text).not.toMatch(/: write\b/);
  });

  it.each(['sdk', 'provider-testing'])('the release publishes the tarball of %s', (target) => {
    const { name } = JSON.parse(read(`packages/${target}/package.json`)) as { name: string };
    // What `pnpm pack` makes of the name of the package.
    const file = name.replace('@', '').replace('/', '-');
    const published = /npm publish "\.\/(.+)-\$VERSION\.tgz"/.exec(
      read('.github/workflows/release.yml'),
    );
    expect(published?.[1]?.replace('$TARGET', target)).toBe(file);
  });
});

describe('container image', () => {
  const dockerfile = read('Dockerfile');

  it('pins every base image and download by digest', () => {
    const stages = [...dockerfile.matchAll(/^FROM \S+ AS (\S+)$/gm)].map(([, name]) => name);
    const bases = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map(([, base]) => base ?? '');
    const external = bases.filter((base) => /[:/]/.test(base));
    expect(external.length).toBe(2);
    for (const base of external) expect(base).toMatch(/@sha256:[0-9a-f]{64}$/);
    for (const base of bases.filter((name) => !external.includes(name) && !name.includes('$'))) {
      expect(['scratch', ...stages]).toContain(base);
    }
    expect(dockerfile).not.toMatch(/^ADD (?!--checksum=sha256:[0-9a-f]{64} )/m);
  });

  // After upgrading playwright-core, follow "Upgrade the browser" in docs/supply-chain.md.
  it('uses the browser build that playwright-core drives', () => {
    const { browsers } = JSON.parse(
      read('apps/server/node_modules/playwright-core/browsers.json'),
    ) as { browsers: { name: string; browserVersion?: string }[] };
    const shell = browsers.find((browser) => browser.name === 'chromium-headless-shell');
    expect(/^ARG CHROMIUM_VERSION=(\S+)$/m.exec(dockerfile)?.[1]).toBe(shell?.browserVersion);
  });

  it('never weakens the sandbox', () => {
    const compose = read('docker/compose.yaml');
    for (const text of [dockerfile, compose]) {
      expect(text).not.toMatch(/--no-sandbox|docker\.sock|privileged: true|cap_add/);
    }
    expect(compose).toContain('cap_drop: [ALL]');
    expect(compose).toMatch(/^ +- seccomp=seccomp\.json$/m);
    expect(dockerfile).toMatch(/^USER 10001:10001$/m);
  });

  it('adds only the sandbox rules to the default seccomp profile', () => {
    const { syscalls, ...rest } = JSON.parse(read('docker/seccomp.json')) as {
      syscalls: { names: string[]; args?: unknown; comment?: string }[];
    };
    const added = syscalls.filter((rule) => rule.comment?.startsWith('Trickstarr:'));
    const original = syscalls.filter((rule) => !added.includes(rule));

    // seccomp/default.json of github.com/moby/profiles at seccomp/v0.3.0, without white space.
    const digest = createHash('sha256').update(JSON.stringify({ ...rest, syscalls: original }));
    expect(digest.digest('hex')).toBe(
      '3e30a4b18c1cab37399d130ba2abfbaa15827f1db45c451253314c635f57907d',
    );
    expect(added.map(({ names, args }) => ({ names, args }))).toEqual([
      {
        names: ['clone', 'unshare'],
        // CLONE_NEWNS, CLONE_NEWCGROUP, CLONE_NEWUTS and CLONE_NEWIPC must all be absent.
        args: [{ index: 0, value: 0x0e020000, op: 'SCMP_CMP_MASKED_EQ' }],
      },
      { names: ['chroot'], args: undefined },
    ]);
  });
});

describe('release gate', () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    for (const undo of cleanup.splice(0)) undo();
  });

  const completed = { state: 'closed', state_reason: 'completed' };
  const reviewed = { protection_rules: [{ type: 'required_reviewers' }] };

  /** Runs the gate in a copy of the repository that holds only what it reads. */
  async function gate(options: {
    tag?: string;
    issue?: unknown;
    environment?: unknown;
    blockers?: unknown;
    isPrivate?: boolean;
  }): Promise<{ code: number; output: string }> {
    const { issue = completed, environment = reviewed, isPrivate = false } = options;
    const root = mkdtempSync(join(tmpdir(), 'trickstarr-gate-'));
    const answers: Record<string, unknown> = {
      '/repos/owner/name/issues/9': issue,
      '/repos/owner/name/environments/release': environment,
    };
    const server: Server = createServer((request, response) => {
      const answer = answers[request.url ?? ''];
      response.statusCode = answer === null || answer === undefined ? 404 : 200;
      response.end(JSON.stringify(answer ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    });

    const write = (path: string, content: unknown) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), JSON.stringify(content));
    };
    write('apps/server/package.json', { version: '1.0.0', private: true });
    write('packages/sdk/package.json', { version: '2.0.0', private: isPrivate });
    write('packages/provider-testing/package.json', { version: '3.0.0' });
    write('release/blockers.json', {
      image: [],
      sdk: [],
      'provider-testing': [],
      ...(options.blockers as object | undefined),
    });
    mkdirSync(join(root, 'scripts'));
    const script = join(root, 'scripts/release-gate.mjs');
    copyFileSync(join(repository, 'scripts/release-gate.mjs'), script);

    const { port } = server.address() as AddressInfo;
    return new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        [script, ...(options.tag === undefined ? [] : [options.tag])],
        {
          env: {
            GITHUB_API_URL: `http://127.0.0.1:${String(port)}`,
            GITHUB_REPOSITORY: 'owner/name',
          },
        },
        (_error, stdout, stderr) => {
          resolve({ code: child.exitCode ?? -1, output: stdout + stderr });
        },
      );
    });
  }

  it.each(['v1.0.0', 'sdk-v2.0.0', 'provider-testing-v3.0.0'])('opens for %s', async (tag) => {
    expect(await gate({ tag })).toMatchObject({ code: 0 });
  });

  it.each([
    ['open acceptance', { issue: { state: 'open' } }, 'issue #9'],
    ['abandoned acceptance', { issue: { ...completed, state_reason: 'not_planned' } }, 'issue #9'],
    ['an unreadable issue', { issue: null }, 'issue #9'],
    ['a missing environment', { environment: null }, 'does not require a reviewer'],
    ['an open environment', { environment: { protection_rules: [] } }, 'require a reviewer'],
    ['a recorded blocker', { blockers: { sdk: ['Not yet.'] } }, 'Not yet.'],
    ['a missing list', { blockers: { sdk: undefined } }, 'has no list'],
    ['a private package', { isPrivate: true }, 'marked private'],
  ])('stays shut for %s', async (_name, options, reason) => {
    const result = await gate({ tag: 'sdk-v2.0.0', ...options });
    expect(result.code).toBe(1);
    expect(result.output).toContain(reason);
  });

  it('refuses a tag that matches no current version', async () => {
    for (const tag of ['v2.0.0', 'sdk-v1.0.0', 'latest']) {
      expect(await gate({ tag })).toMatchObject({ code: 1 });
    }
  });

  it('only reports without a tag', async () => {
    const result = await gate({ issue: null });
    expect(result.code).toBe(0);
    expect(result.output).toContain('image: blocked');
  });
});
