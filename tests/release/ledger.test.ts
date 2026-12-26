import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './world.ts';

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

describe('the ledger of releases', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => {
    world.dispose();
  });

  it('ties a version to a commit, an image and its source code, for everybody', () => {
    const commit = world.commit();
    world.ledger.refresh();
    const entry = { version: '2026.12.26', commit, digest: digest('a'), source: digest('c') };
    expect(world.ledger.reserve(entry, 'https://example.org/1')).toBe('reserved');
    expect(world.clone().read()).toEqual({ reservations: [entry], foreign: [] });
    world.git('fetch', '--quiet', '--tags');
    expect(world.git('cat-file', '-p', '2026.12.26')).toContain(
      'Release-Run: https://example.org/1',
    );
    expect(world.git('rev-parse', '2026.12.26^{commit}')).toBe(commit);
  });

  it('gives a version to one of two writers that saw the same state', () => {
    const [first, second] = [world.commit(), world.commit()];
    const others = world.clone();
    world.ledger.refresh();
    // Neither has seen the tag of the other when it writes its own.
    const mine = { version: '2026.12.26', commit: first, digest: digest('a'), source: digest('c') };
    expect(world.ledger.reserve(mine, 'run')).toBe('reserved');
    expect(others.reserve({ ...mine, commit: second, digest: digest('b') }, 'run')).toBe('taken');
    expect(others.read().reservations).toEqual([mine]);
  });

  it('accepts the same reservation again, but no other image, source code or commit', () => {
    const [first, second] = [world.commit(), world.commit()];
    world.ledger.refresh();
    const entry = {
      version: '2026.12.26',
      commit: first,
      digest: digest('a'),
      source: digest('c'),
    };
    world.ledger.reserve(entry, 'run 1');
    expect(world.ledger.reserve(entry, 'run 2')).toBe('reserved');
    expect(world.ledger.reserve({ ...entry, digest: digest('b') }, 'run')).toBe('taken');
    expect(world.ledger.reserve({ ...entry, commit: second }, 'run')).toBe('taken');
    expect(world.ledger.reserve({ ...entry, source: digest('d') }, 'run')).toBe('taken');
    expect(world.ledger.read().reservations).toEqual([entry]);
  });

  it('recognizes tags that no release has made', () => {
    const commit = world.commit();
    world.git('tag', '2026.12.26');
    world.git('tag', '-a', '2026.12.26.1', '-m', 'By hand');
    world.git('tag', 'v1.0.0');
    world.git('checkout', '--quiet', '--orphan', 'elsewhere');
    world.git('commit', '--quiet', '-m', 'Not on main');
    world.git('tag', '-a', '2026.12.26.2', '-m', `Release\n\nImage-Digest: ${digest('a')}`);
    world.git('checkout', '--quiet', 'main');
    // On main, but nobody can tell what source code belongs to it.
    world.git('tag', '-a', '2026.12.26.3', '-m', `Release\n\nImage-Digest: ${digest('a')}`);
    world.git('push', '--quiet', '--tags');
    world.ledger.refresh();
    expect(world.ledger.read().reservations).toEqual([]);
    expect([...world.ledger.read().foreign].sort()).toEqual([
      '2026.12.26',
      '2026.12.26.1',
      '2026.12.26.2',
      '2026.12.26.3',
    ]);
    expect(
      world.ledger.reserve(
        { version: '2026.12.26', commit, digest: digest('a'), source: digest('c') },
        'run',
      ),
    ).toBe('taken');
  });

  it('follows the first parents of main only, and forgets local tags that the remote does not have', () => {
    const base = world.commit();
    world.git('checkout', '--quiet', '-b', 'topic');
    world.git('commit', '--quiet', '--allow-empty', '-m', 'On a branch');
    world.git('checkout', '--quiet', 'main');
    world.git('merge', '--quiet', '--no-ff', '-m', 'Merge', 'topic');
    world.git('push', '--quiet', 'origin', 'main', `${base}:refs/tags/2026.12.25`);
    world.ledger.refresh();
    expect(world.ledger.history().map(({ sha }) => sha)).toEqual([
      world.git('rev-parse', 'main'),
      base,
    ]);
    world.git('push', '--quiet', 'origin', ':refs/tags/2026.12.25');
    world.ledger.refresh();
    expect(world.ledger.read().foreign).toEqual([]);
  });

  it('says so if the remote takes no tags, and reads files of a commit', () => {
    const commit = world.commit({ files: { 'a.json': { a: 1 } } });
    world.ledger.refresh();
    expect(world.ledger.file(commit, 'a.json')).toBe('{"a":1}');
    expect(world.ledger.file(commit, 'b.json')).toBeUndefined();
    const nowhere = {
      version: '2026.12.26',
      commit: 'f'.repeat(40),
      digest: digest('a'),
      source: digest('c'),
    };
    expect(() => world.ledger.reserve(nowhere, 'run')).toThrow('could not be created');
    expect(() => world.ledger.reserve({ ...nowhere, version: 'latest' }, 'run')).toThrow(
      'Not a version',
    );
  });
});
