import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PackageTarget } from '../../scripts/release/gate.ts';
import {
  createNpm,
  distTag,
  publishPackages,
  type Npm,
  type PublishedVersion,
} from '../../scripts/release/packages.ts';
import { createWorld, DAY, MANIFESTS, NO_BLOCKERS, NOON, type World } from './world.ts';

const SDK = '@trickstarr/sdk';
const TOOLKIT = '@trickstarr/provider-testing';
const entry = (text: string): PublishedVersion => ({
  integrity: `sha512-${createHash('sha512').update(text).digest('base64')}`,
  provenance: true,
});

describe('publishing to npm', () => {
  let directory: string;
  let packages: Map<string, Map<string, PublishedVersion>>;
  let published: string[];
  let lines: string[];
  /** Replaces what npm does with the next package. */
  let behavior: ((name: string, accept: () => void) => void) | undefined;

  const nameOf = (file: string) => (file.includes('provider-testing') ? TOOLKIT : SDK);
  const npm: Npm = {
    versions: (name) => Promise.resolve(packages.get(name)),
    publish(tarball, tag) {
      const file = tarball.split('/').at(-1) ?? '';
      const name = nameOf(file);
      const version = /(\d+\.\d+\.\d+)\.tgz$/.exec(file)?.[1] ?? '';
      const accept = () => {
        packages.get(name)?.set(version, entry(file));
        published.push(`${name}@${version} ${tag}`);
      };
      const act =
        behavior ??
        ((_name: string, run: () => void) => {
          run();
        });
      act(name, accept);
    },
  };
  const tarballs = (version: string) =>
    ['sdk', 'provider-testing'].map((target) => `trickstarr-${target}-${version}.tgz`);
  const publish = (targets: PackageTarget[] = ['sdk', 'provider-testing']) =>
    publishPackages({
      npm,
      directory,
      targets,
      log: (line) => lines.push(line),
      wait: () => Promise.resolve(),
    });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'trickstarr-npm-'));
    packages = new Map([
      [SDK, new Map([['0.1.0', entry('old')]])],
      [TOOLKIT, new Map([['0.1.0', entry('old')]])],
    ]);
    published = [];
    lines = [];
    behavior = undefined;
    const sums = tarballs('0.2.0').map((file) => {
      writeFileSync(join(directory, file), file);
      return `${createHash('sha256').update(file).digest('hex')}  ${file}\n`;
    });
    writeFileSync(join(directory, 'SHA256SUMS'), sums.join(''));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true });
  });

  it('starts with the SDK, which the toolkit needs', async () => {
    await publish();
    expect(published).toEqual([`${SDK}@0.2.0 latest`, `${TOOLKIT}@0.2.0 latest`]);
  });

  it('continues after a failure in between, and never publishes a version twice', async () => {
    behavior = (name, accept) => {
      if (name === TOOLKIT) throw new Error('npm is down');
      accept();
    };
    await expect(publish()).rejects.toThrow(`${TOOLKIT}@0.2.0 was not published`);
    behavior = undefined;
    await publish();
    await publish();
    expect(published).toEqual([`${SDK}@0.2.0 latest`, `${TOOLKIT}@0.2.0 latest`]);
    expect(lines).toContain(`${SDK}@0.2.0 is already published`);
  });

  it('believes npm, not the answer to the upload', async () => {
    behavior = (_name, accept) => {
      accept();
      throw new Error('connection reset');
    };
    await publish();
    expect(published).toHaveLength(2);
    behavior = () => undefined;
    packages.get(SDK)?.delete('0.2.0');
    await expect(publish(['sdk'])).rejects.toThrow('was not published');
  });

  it('stops if npm has something else under the version, or cannot say where it is from', async () => {
    packages.get(SDK)?.set('0.2.0', entry('other content'));
    await expect(publish()).rejects.toThrow('other content');
    packages.get(SDK)?.set('0.2.0', { ...entry('trickstarr-sdk-0.2.0.tgz'), provenance: false });
    await expect(publish()).rejects.toThrow('no provenance');
    expect(published).toEqual([]);
  });

  it('publishes the toolkit only if npm has the SDK it was tested with', async () => {
    await expect(publish(['provider-testing'])).rejects.toThrow('does not have @trickstarr/sdk');
    packages.get(SDK)?.set('0.2.0', entry('other content'));
    await expect(publish(['provider-testing'])).rejects.toThrow('other content');
    expect(published).toEqual([]);
    packages.get(SDK)?.set('0.2.0', entry('trickstarr-sdk-0.2.0.tgz'));
    await publish(['provider-testing']);
    expect(published).toEqual([`${TOOLKIT}@0.2.0 latest`]);
  });

  it('publishes only the tarballs that were tested', async () => {
    writeFileSync(join(directory, 'trickstarr-sdk-0.2.0.tgz'), 'changed');
    await expect(publish()).rejects.toThrow('not the tarball that was tested');
    writeFileSync(join(directory, 'SHA256SUMS'), '');
    await expect(publish()).rejects.toThrow('no tarball');
    expect(published).toEqual([]);
  });

  it.each([
    ['0.3.0', ['0.2.0', '0.1.0'], 'latest'],
    ['0.10.0', ['0.9.0'], 'latest'],
    ['0.2.1', ['0.3.0'], 'previous'],
    ['0.2.0', ['0.3.0-rc.1'], 'latest'],
    ['0.3.0-rc.1', ['0.2.0'], 'next'],
    ['0.1.0', [], 'latest'],
  ])('%s next to %j gets the tag %s', (version, others, tag) => {
    expect(distTag(version, others)).toBe(tag);
  });

  it('refuses a calendar version', () => {
    expect(() => distTag('2026.12.26.1', [])).toThrow('Not an exact SemVer version');
  });

  it('reads versions from the registry', async () => {
    const asked: string[] = [];
    const answer = (status: number, body: unknown) =>
      createNpm({
        url: 'https://npm.example',
        request: (url) => {
          asked.push(url as string);
          return Promise.resolve(new Response(JSON.stringify(body), { status }));
        },
      }).versions(SDK);
    const dist = { integrity: 'sha512-a', attestations: { provenance: {} } };
    expect(
      await answer(200, { versions: { '0.1.0': { dist }, '0.0.1': { dist: { integrity: 'b' } } } }),
    ).toEqual(
      new Map([
        ['0.1.0', { integrity: 'sha512-a', provenance: true }],
        ['0.0.1', { integrity: 'b', provenance: false }],
      ]),
    );
    expect(asked).toEqual(['https://npm.example/@trickstarr%2fsdk']);
    expect(await answer(404, {})).toBeUndefined();
    await expect(answer(500, {})).rejects.toThrow('answered 500');
  });
});

describe('choosing packages', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
    for (const name of [SDK, TOOLKIT]) world.packages.set(name, new Map([['0.1.0', entry('old')]]));
    // The image is not part of this, and must not hold up the packages.
    world.settings.set('rulesets?includes_parents=true', []);
  });
  afterEach(() => {
    world.dispose();
  });
  const chosen = async () => {
    const plan = await world.run('plan');
    return [plan['packages-commit'], plan.packages, plan.action];
  };
  const release = (version: string) => {
    for (const name of [SDK, TOOLKIT]) world.packages.get(name)?.set(version, entry(version));
  };

  it('takes the first commit with a new version, and none while the version stays', async () => {
    const commit = world.commit();
    world.commit();
    world.commit();
    expect(await chosen()).toEqual([commit, 'sdk provider-testing', 'none']);
    release('0.2.0');
    world.commit();
    expect(await chosen()).toEqual(['', '', 'none']);
  });

  it('publishes versions in their order, and only the package that has changed', async () => {
    const first = world.commit();
    const second = world.commit({
      files: { 'packages/provider-testing/package.json': { name: TOOLKIT, version: '0.2.1' } },
    });
    expect(await chosen()).toEqual([first, 'sdk provider-testing', 'none']);
    release('0.2.0');
    expect(await chosen()).toEqual([second, 'provider-testing', 'none']);
  });

  it('finishes what was published in part', async () => {
    const commit = world.commit();
    world.packages.get(SDK)?.set('0.2.0', entry('sdk'));
    expect(await chosen()).toEqual([commit, 'provider-testing', 'none']);
  });

  it('never offers the toolkit without its SDK', async () => {
    world.commit({ files: { 'release/blockers.json': { ...NO_BLOCKERS, sdk: ['Not yet.'] } } });
    expect(await chosen()).toEqual(['', '', 'none']);
  });

  it('waits for the checks, and skips what is private, blocked or unknown to npm', async () => {
    world.commit({ files: MANIFESTS('0.2.0', true) });
    expect(await chosen()).toEqual(['', '', 'none']);
    world.commit({ files: MANIFESTS('0.2.0'), checks: 'failure' });
    expect(await chosen()).toEqual(['', '', 'none']);
    const good = world.commit();
    expect(await chosen()).toEqual([good, 'sdk provider-testing', 'none']);
    world.packages.delete(SDK);
    expect(await chosen()).toEqual(['', '', 'none']);
  });

  const conclude = (commit: string, results: string[], validate = '') =>
    world.run('conclude', {
      IMAGE_OUTCOME: JSON.stringify({ commit: '', results: [] }),
      PACKAGES_OUTCOME: JSON.stringify({ commit, results }),
      VALIDATE: validate,
    });
  /** Ends early, because there are no tarballs. */
  const start = (commit: string) =>
    world.run('npm', { COMMIT: commit, PACKAGES: 'sdk', DIRECTORY: '/nowhere' });

  it('tries another commit with the same version after a failure, and ends after three', async () => {
    const first = world.commit();
    const second = world.commit();
    const fail = (commit: string) => conclude(commit, ['success', 'failure']);
    await fail(first);
    expect((await chosen())[0]).toBe(second);
    for (const commit of [second, second, second, first, first]) await fail(commit);
    expect(await chosen()).toEqual(['', '', 'none']);
    expect((await world.run('plan', { REQUESTED_COMMIT: first }))['packages-commit']).toBe(first);
    expect(world.statuses.every(({ context }) => context === 'release/packages')).toBe(true);
  });

  it('takes the commit that a person asks for, not an older one that is ready, too', async () => {
    const first = world.commit();
    const second = world.commit();
    expect((await chosen())[0]).toBe(first);
    expect((await world.run('plan', { REQUESTED_COMMIT: second }))['packages-commit']).toBe(second);
  });

  it('finds the commit that a person asks for, however many came after it', async () => {
    const first = world.commit({ files: MANIFESTS('0.1.5') });
    for (let count = 0; count < 50; count += 1) {
      world.commit({ files: MANIFESTS('0.1.0'), checks: 'none' });
    }
    expect(await chosen()).toEqual(['', '', 'none']);
    expect((await world.run('plan', { REQUESTED_COMMIT: first }))['packages-commit']).toBe(first);
  });

  it('starts missing checks itself, even while the image is blocked', async () => {
    const date = new Date(NOON.getTime() - DAY);
    const cancelled = world.commit({ checks: 'cancelled', date });
    world.commit({ checks: 'none', date });
    const plan = await world.run('plan');
    expect([plan.validate, plan.packages]).toEqual([cancelled, '']);
    await conclude('', [], plan.validate);
    expect(world.dispatched).toEqual([
      { workflow: 'candidate.yml', inputs: { commit: cancelled } },
    ]);
    world.checks(cancelled, 'success');
    expect(await chosen()).toEqual([cancelled, 'sdk provider-testing', 'none']);
  });

  it('gives a new commit time for its checks, and ends after three cancelled ones', async () => {
    const commit = world.commit({ checks: 'none' });
    expect((await world.run('plan')).validate).toBe('');
    world.now = new Date(NOON.getTime() + DAY);
    expect((await world.run('plan')).validate).toBe(commit);
    for (let count = 0; count < 3; count += 1) world.checks(commit, 'cancelled');
    expect((await world.run('plan')).validate).toBe('');
  });

  describe('that npm has already', () => {
    /** The run starts, and npm takes both packages. */
    const upload = async (commit: string) => {
      await expect(start(commit)).rejects.toThrow('SHA256SUMS');
      release('0.2.0');
    };

    it('takes up a run again that ended before they were verified', async () => {
      const commit = world.commit();
      await upload(commit);
      world.commit();
      expect(await chosen()).toEqual([commit, 'sdk provider-testing', 'none']);
      await conclude(commit, ['success', 'success', 'cancelled']);
      expect((await chosen())[0]).toBe(commit);
      await conclude(commit, ['success', 'success', 'success']);
      expect(await chosen()).toEqual(['', '', 'none']);
    });

    it('verifies them again after a failure, three times at most, and then if a person asks', async () => {
      const commit = world.commit();
      await upload(commit);
      for (let count = 0; count < 3; count += 1) {
        expect((await chosen())[0]).toBe(commit);
        await start(commit).catch(() => undefined);
        await conclude(commit, ['success', 'success', 'failure']);
      }
      expect(await chosen()).toEqual(['', '', 'none']);
      const asked = await world.run('plan', { REQUESTED_COMMIT: commit });
      expect([asked['packages-commit'], asked.packages]).toEqual([commit, 'sdk provider-testing']);
    });

    it('is content if any commit with these versions was verified', async () => {
      const first = world.commit();
      const second = world.commit();
      await conclude(first, ['failure']);
      await upload(second);
      await conclude(second, ['success', 'success', 'success']);
      expect(await chosen()).toEqual(['', '', 'none']);
      world.commit({ files: MANIFESTS('0.3.0') });
      expect((await chosen())[1]).toBe('sdk provider-testing');
    });
  });

  it('leaves old commits alone', async () => {
    world.commit({ date: new Date(NOON.getTime() - 40 * DAY) });
    expect(await chosen()).toEqual(['', '', 'none']);
  });

  it('says that it starts before anything can be at npm', async () => {
    const commit = world.commit();
    await expect(start(commit)).rejects.toThrow('SHA256SUMS');
    expect(world.statuses).toEqual([
      { sha: commit, context: 'release/packages', state: 'pending' },
    ]);
    world.failing.add(`POST statuses/${commit}`);
    await expect(start(commit)).rejects.toThrow('POST statuses');
  });
});
