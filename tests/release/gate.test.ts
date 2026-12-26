import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { matchesRef, recordedBlockers, repositoryBlockers } from '../../scripts/release/gate.ts';
import { createWorld, type World } from './world.ts';

describe('the release gate', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => {
    world.dispose();
  });

  it('opens when everything is confirmed', async () => {
    expect(await repositoryBlockers(world.github)).toEqual({
      image: [],
      sdk: [],
      'provider-testing': [],
    });
  });

  const environment = (value: object) => ['environments/release', value] as const;
  const policies = (...branch_policies: object[]) =>
    ['environments/release/deployment-branch-policies', branch_policies] as const;
  const custom = environment({
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  });
  const ruleset = (value: object) =>
    [
      'rulesets/7',
      {
        rules: [{ type: 'update' }, { type: 'deletion' }],
        conditions: { ref_name: { include: ['~ALL'] } },
        ...value,
      },
    ] as const;

  it.each<[string, string, (readonly [string, unknown])[]]>([
    ['an open acceptance', 'issue #9', [['issues/9', { state: 'open' }]]],
    [
      'an abandoned acceptance',
      'issue #9',
      [['issues/9', { state: 'closed', state_reason: 'not_planned' }]],
    ],
    ['an unreadable issue', 'issue #9', [['issues/9', undefined]]],
    ['an unprotected main', 'main is not protected', [['branches/main', { protected: false }]]],
    ['a missing environment', 'environment "release"', [['environments/release', undefined]]],
    [
      'an environment for every branch',
      'environment "release"',
      [environment({ deployment_branch_policy: null })],
    ],
    [
      'an environment that waits for a person',
      'environment "release"',
      [
        environment({
          protection_rules: [{ type: 'required_reviewers' }],
          deployment_branch_policy: { protected_branches: true },
        }),
      ],
    ],
    [
      'an environment for other branches, too',
      'environment "release"',
      [custom, policies({ name: 'main' }, { name: 'topic/*' })],
    ],
    ['an environment without a list', 'environment "release"', [custom]],
    ['no ruleset', 'No active ruleset', [['rulesets?includes_parents=true', []]]],
    [
      'a ruleset that is off',
      'No active ruleset',
      [['rulesets?includes_parents=true', [{ id: 7, target: 'tag', enforcement: 'disabled' }]]],
    ],
    [
      'a ruleset for branches',
      'No active ruleset',
      [['rulesets?includes_parents=true', [{ id: 7, target: 'branch', enforcement: 'active' }]]],
    ],
    ['tags that can be deleted', 'No active ruleset', [ruleset({ rules: [{ type: 'update' }] })]],
    ['tags that can be moved', 'No active ruleset', [ruleset({ rules: [{ type: 'deletion' }] })]],
    [
      'a ruleset for other tags',
      'No active ruleset',
      [ruleset({ conditions: { ref_name: { include: ['refs/tags/v*'] } } })],
    ],
    [
      'a ruleset with an exception',
      'No active ruleset',
      [ruleset({ conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/2027*'] } } })],
    ],
  ])('stays shut for %s', async (_name, message, settings) => {
    for (const [path, value] of settings) world.settings.set(path, value);
    const { image, sdk } = await repositoryBlockers(world.github);
    expect(image).toEqual([expect.stringContaining(message)]);
    // Tags only matter to the image.
    expect(sdk).toEqual(message === 'No active ruleset' ? [] : image);
  });

  it('accepts a ruleset for main, and an environment that lists main only', async () => {
    world.settings.set('branches/main', { protected: false });
    world.settings.set('rules/branches/main', [{ type: 'pull_request' }]);
    for (const [path, value] of [custom, policies({ name: 'main', type: 'branch' })]) {
      world.settings.set(path, value);
    }
    expect((await repositoryBlockers(world.github)).image).toEqual([]);
  });

  it.each([
    ['refs/tags/*', 'refs/tags/2026.12.26', true],
    ['refs/tags/20[0-9][0-9].*', 'refs/tags/2026.12.26.1', true],
    ['refs/tags/????.??.??', 'refs/tags/2026.12.26', true],
    ['refs/tags/2026.12.26', 'refs/tags/2026x12.26', false],
    ['refs/*', 'refs/tags/2026.12.26', false],
    ['refs/**', 'refs/tags/2026.12.26', true],
    ['refs/tags/v[', 'refs/tags/v[', true],
  ])('%s covers %s: %s', (pattern, ref, expected) => {
    expect(matchesRef(pattern, ref)).toBe(expected);
  });

  it.each([undefined, 'not JSON', '[]', '{"image":"none"}', '{"image":[1]}'])(
    'takes %s for a blocker',
    (text) => {
      expect(recordedBlockers({ file: () => text }, 'HEAD').image).toEqual([
        'release/blockers.json has no list for "image".',
      ]);
    },
  );

  it('can read what this repository records', () => {
    const file = (_commit: string, path: string) =>
      readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const text = JSON.stringify(recordedBlockers({ file }, 'HEAD'));
    expect(text).not.toContain('has no list');
  });
});
