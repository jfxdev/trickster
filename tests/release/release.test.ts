// Whole releases against a real Git remote. Each case is one order of events that GitHub can produce.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { completeRelease, reserveImage } from '../../scripts/release/publish.ts';
import { createReleases, LISTED } from '../../scripts/release/releases.ts';
import { createWorld, DAY, MANIFESTS, NO_BLOCKERS, NOON, type World } from './world.ts';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  world.dispose();
});

/** Lets the workflow run as often as it starts itself. */
async function drain(): Promise<void> {
  for (let runs = 0; runs < 20; runs += 1) {
    const plan = await world.release();
    if (plan.action === 'none') return;
  }
  throw new Error('The releases never end');
}
const versionsOf = () =>
  Object.fromEntries(
    world.ledger.read().reservations.map(({ version, commit }) => [version, commit]),
  );
const SOURCE_FILES = (version: string) => [
  `trickstarr-${version}.sources.json`,
  `trickstarr-${version}.sources.sha256`,
];
const latest = () => world.images.get('latest');
const latestOnGitHub = () =>
  world.releases.filter((entry) => entry.make_latest === 'true').at(-1)?.tag_name;

describe('an automatic release', () => {
  it('needs no number and no tag from anybody', async () => {
    mkdirSync(world.env.ASSETS ?? '', { recursive: true });
    writeFileSync(join(world.env.ASSETS ?? '', 'sbom.json'), '{}');
    const commit = world.commit();
    expect(await world.release()).toMatchObject({
      action: 'build',
      version: '2026.12.26',
      result: 'success',
    });

    const [reservation] = world.ledger.read().reservations;
    expect(reservation).toMatchObject({ version: '2026.12.26', commit });
    expect(world.images.get('2026.12.26')).toBe(reservation?.digest);
    expect(latest()).toBe(reservation?.digest);
    const [release] = world.releases;
    expect(release).toMatchObject({
      tag_name: '2026.12.26',
      draft: false,
      make_latest: 'true',
      assets: ['sbom.json', ...SOURCE_FILES('2026.12.26')],
    });
    for (const text of [
      commit,
      reservation?.digest,
      `ghcr.io/jfxdev/trickstarr:2026.12.26-source\`, \`${reservation?.source ?? ''}`,
      'Provider SDK | 0.2.0',
      'Changes since "the start"',
    ]) {
      expect(release?.body).toContain(text);
    }
    expect(world.statuses).toEqual([{ sha: commit, context: 'release/image', state: 'success' }]);
  });

  it('happens once for each push, in order, and starts again at the first number the next day', async () => {
    const commits = [world.commit()];
    await drain();
    commits.push(world.commit(), world.commit());
    await drain();
    world.now = new Date(NOON.getTime() + DAY);
    commits.push(world.commit());
    await drain();
    expect(versionsOf()).toEqual({
      '2026.12.26': commits[0],
      '2026.12.26.1': commits[1],
      '2026.12.26.2': commits[2],
      '2026.12.27': commits[3],
    });
    expect(world.releases[2]?.body).toContain('Changes since "2026.12.26.1"');
  });

  it('is not repeated by another run for the same commit', async () => {
    world.commit();
    await drain();
    const before = [...world.images];
    expect(await world.release()).toMatchObject({ action: 'none' });
    expect([...world.images]).toEqual(before);
    expect(world.releases).toHaveLength(1);
  });

  it('starts with the newest commit that can be released, not with the whole history', async () => {
    world.commit();
    world.commit();
    const commit = world.commit();
    world.commit({ checks: 'failure' });
    await drain();
    expect(versionsOf()).toEqual({ '2026.12.26': commit });
  });
});

describe('no commit is lost', () => {
  it('when GitHub replaces a waiting run by a newer one', async () => {
    world.commit();
    await drain();
    // Three pushes, but only the run for the last of them survives in the queue.
    const commits = [world.commit(), world.commit(), world.commit()];
    await drain();
    expect(Object.values(versionsOf()).slice(1)).toEqual(commits);
  });

  it('when the checks of an older commit end last', async () => {
    const first = world.commit();
    await drain();
    const slow = world.commit({ checks: 'running' });
    const fast = world.commit();
    await drain();
    expect(versionsOf()).toEqual({ '2026.12.26': first, '2026.12.26.1': fast });
    const digest = latest();

    world.checks(slow, 'success');
    await drain();
    expect(versionsOf()).toMatchObject({ '2026.12.26.2': slow });
    // It has the higher number, but `latest` stays with the newer commit.
    expect(latest()).toBe(digest);
    expect(world.images.get('2026.12.26.1')).toBe(digest);
    expect(latestOnGitHub()).toBe('2026.12.26.1');
  });

  it('when its checks never ran or were cancelled: they are started, a few times at most', async () => {
    world.commit();
    await drain();
    world.dispatched.length = 0;
    const date = new Date(NOON.getTime() - 2 * 60 * 60 * 1000);
    const commits = [
      world.commit({ checks: 'none', date }),
      world.commit({ checks: 'cancelled', date }),
    ];
    // This one is so new that its run may not be visible yet.
    const recent = world.commit({ checks: 'none' });
    await world.release();
    const asked = world.dispatched.filter((entry) => entry.workflow === 'candidate.yml');
    expect(asked.map(({ inputs }) => inputs.commit).sort()).toEqual([...commits].sort());
    expect(world.lines.join('\n')).toContain(`${recent.slice(0, 12)}\` waiting for its checks`);

    world.checks(commits[1] ?? '', 'cancelled');
    world.checks(commits[1] ?? '', 'cancelled');
    expect((await world.run('plan')).validate).toBe(commits[0]);
  });

  it('when its checks failed at first and were run again', async () => {
    world.commit();
    await drain();
    const commit = world.commit({ checks: 'failure' });
    expect(await world.release()).toMatchObject({ action: 'none' });
    expect(world.lines.join('\n')).toContain(`${commit.slice(0, 12)}\` failed its checks`);
    world.checks(commit, 'success');
    await drain();
    expect(versionsOf()).toMatchObject({ '2026.12.26.1': commit });
  });
});

describe('failed checks', () => {
  it('keep a commit from being released, and hold up no other', async () => {
    world.commit();
    await drain();
    const bad = world.commit({ checks: 'failure' });
    const good = world.commit();
    await drain();
    expect(Object.values(versionsOf())).toContain(good);
    expect(Object.values(versionsOf())).not.toContain(bad);
  });

  it('of the final image use up no number', async () => {
    world.commit();
    await drain();
    const commit = world.commit();
    expect(await world.release({ image: 'failure' })).toMatchObject({ version: '2026.12.26.1' });
    expect(world.statuses[0]).toEqual({
      sha: commit,
      context: 'release/image',
      state: 'failure',
    });
    expect(world.images.has('2026.12.26.1')).toBe(false);
    expect(await world.release()).toMatchObject({ version: '2026.12.26.1', result: 'success' });
  });

  it('of an image let the next commit go first, and stop after three attempts', async () => {
    world.commit();
    await drain();
    const bad = world.commit();
    await world.release({ image: 'failure' });
    const good = world.commit();
    expect(await world.release()).toMatchObject({ commit: good, result: 'success' });
    await world.release({ image: 'failure' });
    await world.release({ image: 'failure' });
    expect(await world.release()).toMatchObject({ action: 'none' });
    expect(world.lines.join('\n')).toContain(`${bad.slice(0, 12)}\` given up: after 3 attempts`);
    // Until somebody asks for it.
    expect(await world.release({ requested: bad })).toMatchObject({
      commit: bad,
      result: 'success',
    });
  });

  it('of an image that never gets ready hold up nobody: GitHub cancels a job after its time limit', async () => {
    world.commit();
    await drain();
    const hangs = world.commit();
    const good = world.commit();
    const order: (string | undefined)[] = [];
    for (let runs = 0; runs < 6; runs += 1) {
      const isHanging = (await world.run('plan')).commit === hangs;
      const { commit } = await world.release({ image: isHanging ? 'cancelled' : 'success' });
      order.push(commit);
    }
    expect(order).toEqual([hangs, good, hangs, hangs, '', '']);
    expect(world.lines.join('\n')).toContain(`${hangs.slice(0, 12)}\` given up: after 3 attempts`);
  });

  it('only count if they are those of main', async () => {
    world.commit();
    await drain();
    const commit = world.commit({ checks: 'none' });
    world.checks(commit, 'success');
    const run = world.runs[0] ?? {};
    for (const forged of [
      { head_branch: 'topic' },
      { event: 'pull_request' },
      { path: '.github/workflows/other.yml' },
      { event: 'workflow_dispatch', display_title: 'Something else' },
    ]) {
      world.runs[0] = { ...run, ...forged };
      expect(await world.run('plan')).toMatchObject({ action: 'none' });
    }
    // Started for this commit from main, whose tip is another one.
    world.runs[0] = { ...run, event: 'workflow_dispatch', head_sha: 'f'.repeat(40) };
    expect(await world.run('plan')).toMatchObject({ action: 'build', commit });
  });

  it('are over once the job for them has succeeded, even if the run goes on or fails after that', async () => {
    const commit = world.commit({ checks: 'running' });
    expect(await world.run('plan')).toMatchObject({ action: 'none' });
    world.jobs.set(1, [{ name: 'Accepted', conclusion: 'success' }]);
    expect(await world.run('plan')).toMatchObject({ action: 'build', commit });
    world.runs[0] = { ...world.runs[0], status: 'completed', conclusion: 'failure' };
    expect(await world.run('plan')).toMatchObject({ action: 'build', commit });
  });
});

describe('an interrupted release', () => {
  it.each([
    ['before its source code is uploaded', 'registry.pushLayout', 'build'],
    ['before the version is reserved', 'registry.push', 'build'],
    ['before its source code has its tag', 'registry.sourceTag', 'resume'],
    ['before the image has its tag', 'registry.tag', 'resume'],
    ['at the notes', 'POST releases/generate-notes', 'resume'],
    ['before the release exists', 'POST releases', 'resume'],
    ['between the files of the release', 'upload', 'resume'],
    ['before the release is public', 'PATCH releases', 'resume'],
    ['before latest has moved', 'registry.latest', 'resume'],
  ])('%s is finished by the next run', async (_name, operation, action) => {
    mkdirSync(world.env.ASSETS ?? '', { recursive: true });
    writeFileSync(join(world.env.ASSETS ?? '', 'sbom.json'), '{}');
    world.commit();
    await drain();
    world.sourceCode = 'A security update';
    const commit = world.commit();
    world.failing.add(operation);
    expect(await world.release()).toMatchObject({ action: 'build', result: 'failure' });
    const reserved = world.ledger.read().reservations.find((entry) => entry.commit === commit);

    expect(await world.release()).toMatchObject({
      action,
      version: '2026.12.26.1',
      result: 'success',
    });
    const finished = world.ledger.read().reservations.filter((entry) => entry.commit === commit);
    expect(finished).toHaveLength(1);
    // What had been reserved is what is out now: nothing was built again.
    if (reserved !== undefined) expect(finished[0]).toEqual(reserved);
    expect(world.images.get('2026.12.26.1')).toBe(finished[0]?.digest);
    expect(latest()).toBe(finished[0]?.digest);
    expect(world.images.get('2026.12.26.1-source')).toBe(finished[0]?.source);
    const releases = world.releases.filter((entry) => entry.tag_name === '2026.12.26.1');
    expect(releases).toMatchObject([
      { draft: false, assets: ['sbom.json', ...SOURCE_FILES('2026.12.26.1')] },
    ]);
    expect(await world.release()).toMatchObject({ action: 'none' });
  });

  it('of an older commit is finished without moving latest back', async () => {
    world.commit();
    await drain();
    world.commit();
    world.failing.add('registry.tag');
    await world.release();
    world.commit();
    await drain();
    expect(Object.keys(versionsOf())).toEqual(['2026.12.26', '2026.12.26.1', '2026.12.26.2']);
    expect(world.images.has('2026.12.26.1')).toBe(true);
    expect(latest()).toBe(world.images.get('2026.12.26.2'));
    expect(latestOnGitHub()).toBe('2026.12.26.2');
  });

  it('keeps its version when it is finished on another day', async () => {
    world.commit();
    world.failing.add('registry.tag');
    await world.release();
    world.now = new Date(NOON.getTime() + DAY);
    expect(await world.release()).toMatchObject({ version: '2026.12.26', result: 'success' });
    world.commit();
    expect(await world.release()).toMatchObject({ version: '2026.12.27' });
  });
});

describe('versions cannot change', () => {
  const failure = (work: () => unknown): unknown => {
    try {
      return work();
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };

  it('in the registry, whoever moved the tag', async () => {
    world.commit();
    world.failing.add('PATCH releases');
    await world.release();
    const other = `sha256:${'0'.repeat(64)}`;
    world.images.set('2026.12.26', other);
    expect(await world.release()).toMatchObject({ result: 'failure' });
    expect(world.images.get('2026.12.26')).toBe(other);
    expect(world.releases.every((entry) => entry.draft)).toBe(true);
  });

  it('without somebody noticing, and a tag that has been deleted comes back', async () => {
    world.commit();
    await drain();
    const digest = world.images.get('2026.12.26');
    world.images.delete('2026.12.26');
    expect(await world.release()).toMatchObject({ action: 'resume', result: 'success' });
    expect(world.images.get('2026.12.26')).toBe(digest);
    world.images.set('2026.12.26', `sha256:${'0'.repeat(64)}`);
    expect(await world.release()).toMatchObject({ action: 'resume', result: 'failure' });
    expect(latest()).toBe(digest);
    expect(world.releases).toHaveLength(1);
  });

  it('and numbers that exist in Git or in the registry are skipped', async () => {
    const commit = world.commit();
    world.git('tag', '2026.12.26');
    world.git('push', '--quiet', '--tags');
    world.images.set('2026.12.26.1', `sha256:${'0'.repeat(64)}`);
    await drain();
    expect(versionsOf()).toEqual({ '2026.12.26.2': commit });
    expect(world.lines.join('\n')).toContain('The tag 2026.12.26 was not made by a release');
  });

  it('and a tag that somebody made for a later day stops nothing until then', async () => {
    const commit = world.commit();
    world.git('tag', '2027.01.01');
    world.git('push', '--quiet', '--tags');
    await drain();
    expect(versionsOf()).toEqual({ '2026.12.26': commit });
    world.now = new Date('2027-01-01T12:00:00Z');
    const next = world.commit();
    await drain();
    expect(versionsOf()).toEqual({ '2026.12.26': commit, '2027.01.01.1': next });
  });

  it('and a tag that somebody makes after the plan is noticed', async () => {
    const commit = world.commit();
    world.git('tag', '2026.12.26.3');
    world.git('push', '--quiet', '--tags');
    const { ledger, registry } = world;
    const request = {
      version: '2026.12.26',
      commit,
      plannedAt: world.now,
      now: world.now,
      archive: world.build('2026.12.26', commit),
      source: await world.source(),
      run: 'run',
    };
    expect(failure(() => reserveImage({ ledger, registry }, request))).toBe('VERSION_TAKEN');
  });

  it('when two runs release at the same time', async () => {
    const [first, second] = [world.commit(), world.commit()];
    const source = await world.source();
    const others = world.clone();
    const { registry } = world;
    const request = (commit: string) => ({
      version: '2026.12.26',
      commit,
      plannedAt: world.now,
      now: world.now,
      archive: world.build('2026.12.26', commit),
      source,
      run: 'run',
    });
    // The other run has checked everything and is about to create its tag when this one does.
    const [mine, theirs] = [request(first), request(second)];
    const late = {
      ...others,
      reserve: (...args: Parameters<typeof others.reserve>) => {
        reserveImage({ ledger: world.ledger, registry }, mine);
        return others.reserve(...args);
      },
    };
    expect(failure(() => reserveImage({ ledger: late, registry }, theirs))).toBe('VERSION_TAKEN');
    world.ledger.refresh();
    expect(versionsOf()).toEqual({ '2026.12.26': first });
  });

  it('and a plan that is out of date is refused', async () => {
    const [first, second] = [world.commit(), world.commit()];
    const source = await world.source();
    const { ledger, registry } = world;
    const attempt = (commit: string, version: string, changes: object = {}) =>
      failure(() =>
        reserveImage(
          { ledger, registry },
          {
            version,
            commit,
            plannedAt: world.now,
            now: world.now,
            archive: world.build(version, commit),
            source,
            run: 'run',
            ...changes,
          },
        ),
      );
    expect(attempt(first, '2026.12.26', { now: new Date(NOON.getTime() + DAY) })).toBe(
      'STALE_PLAN',
    );
    expect(attempt('f'.repeat(40), '2026.12.26')).toBe('UNKNOWN');
    expect(attempt(first, '2026.12.26', { archive: world.build('0.0.0-dev', first) })).toBe(
      'WRONG_IMAGE',
    );
    expect(attempt(first, '2026.12.26.1')).toMatch(/^sha256:/);
    // The same commit under a second version, and a version that comes before an existing one.
    expect(attempt(first, '2026.12.26.2')).toBe('STALE_PLAN');
    expect(attempt(second, '2026.12.26')).toBe('VERSION_TAKEN');
    world.images.set('2026.12.27', 'sha256:other');
    expect(attempt(second, '2026.12.27')).toBe('VERSION_TAKEN');
    await expect(world.run('lookup', { VERSION: '2026.12.28' })).rejects.toThrow('not reserved');
  });

  it('and a commit that got two of them is only released as one', async () => {
    const commit = world.commit();
    const { ledger, registry } = world;
    const source = await world.source();
    ledger.refresh();
    for (const version of ['2026.12.26', '2026.12.26.1']) {
      const archive = world.build(version, commit);
      const { digest } = registry.archive(archive);
      registry.push(archive, digest);
      ledger.reserve({ version, commit, digest, source }, 'run');
    }
    await drain();
    expect(world.releases.map((entry) => entry.tag_name)).toEqual(['2026.12.26']);
    const releases = createReleases(world.github);
    const request = { image: 'i', repository: 'r', sdk: '0.2.0', assets: [] };
    await expect(
      completeRelease({ ledger, registry, releases }, { ...request, version: '2026.12.26.1' }),
    ).rejects.toThrow('already released as 2026.12.26');
    await expect(
      completeRelease({ ledger, registry, releases }, { ...request, version: '2026.12.30' }),
    ).rejects.toThrow('not reserved');
  });
});

describe('the source code', () => {
  const sourceOf = (version: string) => world.images.get(`${version}-source`);

  it('is there before anybody can get the image, at every step', async () => {
    world.commit();
    await drain();
    expect(world.actions).toEqual([
      'download',
      'push source',
      'push image',
      'tag 2026.12.26-source',
      'tag 2026.12.26',
      'tag latest',
    ]);
    expect(world.ledger.read().reservations[0]?.source).toBe(sourceOf('2026.12.26'));
  });

  it('is only downloaded and uploaded again if it is different', async () => {
    world.commit();
    world.commit();
    await drain();
    world.commit();
    await drain();
    expect(sourceOf('2026.12.26.1')).toBe(sourceOf('2026.12.26'));
    expect(world.actions.filter((action) => action === 'push source')).toHaveLength(1);

    world.sourceCode = 'A security update';
    world.commit();
    await drain();
    expect(world.actions.filter((action) => action === 'push source')).toHaveLength(2);
    expect(sourceOf('2026.12.26.2')).not.toBe(sourceOf('2026.12.26'));
  });

  it('was uploaded by a run that ended after that: the next one does not repeat it', async () => {
    world.commit();
    world.failing.add('registry.push');
    expect(await world.release()).toMatchObject({ result: 'failure' });
    expect(await world.release()).toMatchObject({ action: 'build', result: 'success' });
    expect(world.actions.filter((action) => action === 'push source')).toHaveLength(1);
  });

  it('that is not in the registry keeps the image from being uploaded', () => {
    const commit = world.commit();
    const { ledger, registry } = world;
    const request = {
      version: '2026.12.26',
      commit,
      plannedAt: world.now,
      now: world.now,
      archive: world.build('2026.12.26', commit),
      source: `sha256:${'0'.repeat(64)}`,
      run: 'run',
    };
    expect(() => reserveImage({ ledger, registry }, request)).toThrow('does not have the source');
    expect(world.actions).toEqual([]);
    expect(ledger.read().reservations).toEqual([]);
  });

  it('is never replaced under the name of a version', async () => {
    world.commit();
    world.failing.add('PATCH releases');
    await world.release();
    const other = `sha256:${'0'.repeat(64)}`;
    world.images.set('2026.12.26-source', other);
    world.images.delete('2026.12.26');
    expect(await world.release()).toMatchObject({ action: 'resume', result: 'failure' });
    expect(sourceOf('2026.12.26')).toBe(other);
    // Nor does the image come out next to the wrong one.
    expect(world.images.has('2026.12.26')).toBe(false);
  });

  it('of an old release gets its tag back, or is reported for as long as the image is there', async () => {
    world.commit();
    await drain();
    world.sourceCode = 'A security update';
    world.commit();
    await drain();
    const digest = sourceOf('2026.12.26') ?? '';
    world.images.delete('2026.12.26-source');
    expect(await world.release()).toMatchObject({ action: 'resume', result: 'success' });
    expect(sourceOf('2026.12.26')).toBe(digest);
    expect(latest()).toBe(world.images.get('2026.12.26.1'));

    world.lose(digest);
    for (let runs = 0; runs < 3; runs += 1) {
      expect(await world.release()).toMatchObject({ version: '2026.12.26', result: 'failure' });
    }
    expect(await world.release()).toMatchObject({ action: 'none' });
    expect(world.lines.join('\n')).toContain('given up: after 3 attempts');

    // The way back from docs/supply-chain.md: the same packages have the same digest.
    world.sourceCode = 'The first source';
    expect(await world.source()).toBe(digest);
    const [commit] = world.ledger
      .read()
      .reservations.filter(({ version }) => version === '2026.12.26')
      .map((entry) => entry.commit);
    expect(await world.release({ requested: commit ?? '' })).toMatchObject({ result: 'success' });
    expect(sourceOf('2026.12.26')).toBe(digest);
  });

  it('may go when the image is gone', async () => {
    world.commit();
    await drain();
    world.sourceCode = 'A security update';
    world.commit();
    await drain();
    for (const tag of ['2026.12.26', '2026.12.26-source']) world.lose(world.images.get(tag) ?? '');
    expect(await world.release()).toMatchObject({ action: 'none' });
  });
});

describe('blockers', () => {
  it('of the repository stop everything', async () => {
    world.commit();
    world.settings.set('issues/9', { state: 'open' });
    expect(await world.release()).toMatchObject({ action: 'none', packages: '' });
    expect(world.lines.join('\n')).toContain('issue #9, is not completed');
    expect(world.images.size).toBe(0);
    expect(world.dispatched).toEqual([]);
  });

  it('that a commit records hold it for good, and older commits as long as main has them', async () => {
    const first = world.commit();
    await drain();
    const waiting = world.commit();
    const held = world.commit({
      files: { 'release/blockers.json': { ...NO_BLOCKERS, image: ['Not yet.'] } },
    });
    expect(await world.release()).toMatchObject({ action: 'none' });
    const clear = world.commit({ files: { 'release/blockers.json': NO_BLOCKERS } });
    await drain();
    expect(Object.values(versionsOf())).toEqual([first, waiting, clear]);
    expect(world.lines.join('\n')).toContain(
      `${held.slice(0, 12)}\` held by its own blockers: Not yet.`,
    );
  });

  it('are listed for the files that somebody works on', async () => {
    world.commit({ files: MANIFESTS('0.2.0', true) });
    world.ledger.refresh();
    await world.run('blockers');
    const text = world.lines.join('\n');
    expect(text).toContain('**image**: nothing');
    expect(text).toContain('marked private');
    expect(text).toContain('npm does not know the package');
  });
});

describe('the workflow', () => {
  it('starts itself again only if something may be left', async () => {
    world.commit();
    await world.release({ image: 'failure' });
    expect(world.dispatched).toEqual([]);
    await world.release();
    expect(world.dispatched).toEqual([{ workflow: 'release.yml', inputs: {} }]);
  });

  it('gives up on commits that are too old, and says so', async () => {
    world.commit();
    await drain();
    world.commit({ date: new Date(NOON.getTime() - 40 * DAY) });
    expect(await world.release()).toMatchObject({ action: 'none' });
    expect(world.lines.join('\n')).toContain('too old');
  });

  it('refuses requests for unknown commits, and does not guess when the registry does not answer', async () => {
    world.commit();
    await expect(world.run('plan', { REQUESTED_COMMIT: 'f'.repeat(40) })).rejects.toThrow(
      'history of main',
    );
    await expect(world.run('plan', { REQUESTED_COMMIT: 'main' })).rejects.toThrow('full SHA');
    // Before the first release there is no image to ask about.
    world.failing.add('registry.tags');
    expect(await world.release()).toMatchObject({ result: 'success' });
    world.failing.add('registry.tags');
    await expect(world.run('plan')).rejects.toThrow('registry.tags failed');
  });

  it('needs to know how the jobs ended', async () => {
    const outcome = JSON.stringify({ commit: '', results: ['skipped'] });
    await world.run('conclude', { IMAGE_OUTCOME: outcome, PACKAGES_OUTCOME: outcome });
    expect(world.statuses).toEqual([]);
    await expect(world.run('conclude')).rejects.toThrow('IMAGE_OUTCOME is not set');
  });

  it('and nothing is decided once GitHub does not list all releases any more', async () => {
    const release = { tag_name: '2026.12.26', draft: false };
    const list = () => Promise.resolve(Array.from({ length: LISTED }, () => release));
    await expect(createReleases({ ...world.github, list }).published()).rejects.toThrow(
      'more releases than GitHub lists',
    );
  });
});
