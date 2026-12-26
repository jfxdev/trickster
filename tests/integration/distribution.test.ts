import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sourceTag } from '../../scripts/release/sources.ts';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(repository, path), 'utf8');
const workflows = readdirSync(join(repository, '.github/workflows')).map(
  (name) => [name, read(`.github/workflows/${name}`)] as const,
);

describe('workflows', () => {
  it.each(workflows)('%s pins every action to a commit', (_name, text) => {
    const uses = [...text.matchAll(/^ +(?:- )?uses: (.+)/gm)].map(([, reference]) => reference);
    expect(uses.length).toBeGreaterThan(0);
    for (const reference of uses) {
      expect(reference).toMatch(/^(\.\/\.github\/|[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$)/);
    }
  });

  it.each(workflows)('%s grants nothing beyond reading by default', (name, text) => {
    expect(text).toMatch(/^permissions:( \{\}|\n {2}contents: read\n(?! {2}\w))/m);
    expect(text).not.toContain('pull_request_target');
    const granted = [...text.matchAll(/^ {6}([\w-]+): write\b/gm)].map(([, scope]) => scope);
    expect(text.match(/: write\b/g) ?? []).toHaveLength(granted.length);
    // Starting the next workflow is all that a candidate may do.
    if (name === 'candidate.yml') expect(granted).toEqual(['actions']);
    else if (name !== 'release.yml') expect(granted).toEqual([]);
  });

  it.each(workflows)('%s never puts foreign text into a script', (_name, text) => {
    for (const [, script] of text.matchAll(/^ +(?:- )?run: (.+(?:\n {10,}.*)*)/gm)) {
      expect(script).not.toContain('${{');
    }
  });

  it('every gate runs for a candidate, and is reported as one job', () => {
    const text = read('.github/workflows/candidate.yml');
    const used = [...text.matchAll(/uses: \.\/\.github\/workflows\/(.+)/g)].map(([, file]) => file);
    expect(used.sort()).toEqual(['ci.yml', 'container.yml', 'interop.yml', 'packages.yml']);
    const [, needs = ''] = /name: Accepted\n +needs: \[(.+)\]/.exec(text) ?? [];
    expect(needs.split(', ')).toHaveLength(used.length);
    expect(text).not.toMatch(/^ *concurrency:|continue-on-error|always\(\)/m);
    // The release finds a commit by this title.
    expect(text).toContain('run-name: Candidate ${{ inputs.commit || github.sha }}');
    for (const file of used) {
      const gate = read(`.github/workflows/${file ?? ''}`);
      expect(gate).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
      expect(gate).toContain('github.event.pull_request.number || github.run_id');
      const checkouts = gate.match(/uses: actions\/checkout@/g) ?? [];
      expect(gate.match(/ref: \$\{\{ inputs\.commit \|\| github\.sha \}\}/g)).toHaveLength(
        checkouts.length,
      );
    }
  });

  it('a release starts from main only, without a tag, and never builds where it publishes', () => {
    const text = read('.github/workflows/release.yml');
    expect(text).toContain("github.ref == 'refs/heads/main'");
    expect(text).not.toMatch(/^ {2}push:|tags:/m);
    expect(text).toMatch(/concurrency:\n {2}group: .+\n {2}cancel-in-progress: false/);
    const jobs = text.split(/^ {2}(?=[\w-]+:$)/m);
    const publishing = jobs.filter((job) => job.includes('environment: release'));
    expect(publishing.map((job) => job.split(':')[0])).toEqual([
      'publish-source',
      'publish-image',
      'publish-packages',
    ]);
    for (const job of publishing) {
      expect(job).not.toMatch(/pnpm|npm install|container-build|docker build /);
      expect(job).toContain('actions/download-artifact@');
    }
    for (const job of jobs.filter((entry) => /(packages|contents|id-token): write/.test(entry))) {
      expect(publishing).toContain(job);
    }
    // No job is forgotten when it is decided whether a release has worked.
    const conclude = jobs.find((job) => job.startsWith('conclude:')) ?? '';
    const names = jobs.slice(jobs.findIndex((job) => job.startsWith('plan:')) + 1);
    for (const [job = ''] of names.map((entry) => entry.split(':'))) {
      if (job !== 'conclude') expect(conclude).toContain(`needs.${job}.result`);
    }
  });

  it('an image is only published after its source code', () => {
    const container = read('.github/workflows/container.yml');
    expect(container).toContain('run: node scripts/release/cli.ts inventory');
    const text = read('.github/workflows/release.yml');
    const [, job = ''] = /^ {2}publish-image:\n([^]+?)^ {2}\w/m.exec(text) ?? [];
    expect(job).toContain('needs: [plan, image, publish-source]');
    expect(job).toContain("needs.publish-source.result == 'success'");
    expect(job).toContain('SOURCE_DIGEST: ${{ needs.publish-source.outputs.digest }}');
    expect(job.match(/uses: actions\/attest@/g)).toHaveLength(2);
  });

  it('what runs once a week does not run in the hourly release', () => {
    // In a workflow that another one calls, this is the event of the caller.
    for (const [, text] of workflows) {
      for (const [, condition] of text.matchAll(/if: (.*github\.event_name == 'schedule'.*)/g)) {
        expect(condition).toContain("inputs.commit == ''");
      }
    }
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

  it('says which release it is, in its labels and to the server', () => {
    expect(dockerfile).toContain('org.opencontainers.image.version="$VERSION"');
    expect(dockerfile).toContain('org.opencontainers.image.revision="$REVISION"');
    expect(dockerfile).toContain('> /app/apps/server/build.json');
    // Nobody maintains a version of the application by hand.
    for (const path of ['package.json', 'apps/server/package.json', 'apps/web/package.json']) {
      expect(JSON.parse(read(path))).toMatchObject({ version: '0.0.0', private: true });
    }
  });

  it("has Debian's own Chromium, in one exact version from a dated archive, and no other browser", () => {
    expect(dockerfile).toMatch(/^ARG DEBIAN_SNAPSHOT=\d{8}T\d{6}Z$/m);
    expect(dockerfile).toMatch(/^ARG CHROMIUM_VERSION=\d+\.\d+\.\d+\.\d+-\d+~deb13u\d+$/m);
    expect(dockerfile).toContain('"chromium-headless-shell=$CHROMIUM_VERSION"');
    // Whether Google's build may be passed on is not settled. See docs/licensing.md.
    expect(dockerfile).not.toMatch(/chrome-for-testing|playwright.* install/);
  });

  it('says where its source code is, under the name that a release gives it', () => {
    expect(dockerfile).toMatch(/^COPY LICENSE docs\/licensing\.md \/licenses\/$/m);
    expect(read('docs/licensing.md')).toContain(
      `oras pull ghcr.io/jfxdev/trickstarr:${sourceTag('<version>')}`,
    );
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
