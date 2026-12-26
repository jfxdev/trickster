import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  recordedBlockers,
  repositoryBlockers,
  REQUIRED_CHECKS,
} from '../../scripts/release/gate.ts';
import { createWorld, RULESETS, type World } from './world.ts';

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

  const mainWithout = (...types: string[]) =>
    [
      'rules/branches/main',
      RULESETS.main.rules.filter(({ type }) => !types.includes(type)),
    ] as const;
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
    ['an unprotected main', 'it lacks a ruleset', [['rules/branches/main', []]]],
    ['unreadable rules', 'it lacks a ruleset', [['rules/branches/main', undefined]]],
    [
      'a main that takes pushes, or can be rewritten or deleted',
      'it lacks pull requests, a block on force pushes, a block on deletion.',
      [mainWithout('pull_request', 'non_fast_forward', 'deletion')],
    ],
    [
      'a main that does not wait for checks',
      'it lacks the check "Quality (Node 22)"',
      [mainWithout('required_status_checks')],
    ],
    [
      'checks that are not all required',
      'it lacks the check "Image (amd64)" from GitHub Actions.',
      [
        [
          'rules/branches/main',
          JSON.parse(
            JSON.stringify(RULESETS.main.rules).replace('Image (amd64)', 'Image'),
          ) as unknown,
        ],
      ],
    ],
    [
      'checks that any app may report',
      'it lacks the check "Quality (Node 22)" from GitHub Actions',
      [
        [
          'rules/branches/main',
          JSON.parse(
            JSON.stringify(RULESETS.main.rules).replaceAll(',"integration_id":15368', ''),
          ) as unknown,
        ],
      ],
    ],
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
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        }),
      ],
    ],
    [
      'an environment for other branches, too',
      'environment "release"',
      [custom, policies({ name: 'main' }, { name: 'topic/*' })],
    ],
    [
      'an environment for all protected branches',
      'environment "release"',
      [
        environment({
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        }),
      ],
    ],
    [
      'a ruleset for some versions only',
      'No active ruleset',
      [ruleset({ conditions: { ref_name: { include: ['refs/tags/2026.*'] } } })],
    ],
    [
      'a ruleset without one version',
      'No active ruleset',
      [
        ruleset({
          conditions: {
            ref_name: { include: ['refs/tags/[0-9]*'], exclude: ['refs/tags/2026.12.26.1'] },
          },
        }),
      ],
    ],
    ['an environment without a list', 'environment "release"', [custom, policies()]],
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

  it('accepts an environment that lists main only', async () => {
    for (const [path, value] of [custom, policies({ name: 'main', type: 'branch' })]) {
      world.settings.set(path, value);
    }
    expect((await repositoryBlockers(world.github)).image).toEqual([]);
  });

  it.each(['~ALL', 'refs/tags/**', 'refs/tags/*', 'refs/tags/[0-9]*'])(
    'takes %s for a protection of every version',
    async (pattern) => {
      const include = ['refs/tags/v*', pattern];
      for (const [path, value] of [ruleset({ conditions: { ref_name: { include } } })]) {
        world.settings.set(path, value);
      }
      expect((await repositoryBlockers(world.github)).image).toEqual([]);
    },
  );

  it.each([undefined, 'not JSON', '[]', '{"image":"none"}', '{"image":[1]}'])(
    'takes %s for a blocker',
    (text) => {
      expect(recordedBlockers({ file: () => text }, 'HEAD').image).toEqual([
        'release/blockers.json has no list for "image".',
      ]);
    },
  );

  it('asks for the jobs that every pull request has, and so does the ruleset to import', () => {
    const workflow = (name: string) =>
      readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    const jobs = ['ci', 'container', 'packages'].flatMap((name) => {
      const text = workflow(name);
      expect(text).toMatch(/^ {2}pull_request:$/m);
      expect(text).not.toMatch(/^ +paths/m);
      const versions = /node: \[(.+)\]/.exec(text)?.[1]?.split(', ') ?? [];
      return [...text.matchAll(/^ {4}name: (.+)$/gm)].flatMap(([, job = '']) =>
        job.includes('${{') ? versions.map((node) => job.replace(/\$\{\{.*\}\}/, node)) : [job],
      );
    });
    expect([...REQUIRED_CHECKS].sort()).toEqual(jobs.sort());
    const { parameters } =
      RULESETS.main.rules.find(({ type }) => type === 'required_status_checks') ?? {};
    // 15368 is GitHub Actions. Another app cannot report these checks.
    expect(parameters).toMatchObject({
      required_status_checks: REQUIRED_CHECKS.map((context) => ({
        context,
        integration_id: 15368,
      })),
    });
    for (const { enforcement } of Object.values(RULESETS)) expect(enforcement).toBe('active');
    // A required one would wait forever where the workflow does not run.
    expect(workflow('interop')).toMatch(/^ +paths/m);
  });

  it('can read what this repository records', () => {
    const file = (_commit: string, path: string) =>
      readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const text = JSON.stringify(recordedBlockers({ file }, 'HEAD'));
    expect(text).not.toContain('has no list');
  });
});
