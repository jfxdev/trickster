// What has to be true before anything is published. Fails closed: what cannot be confirmed is a blocker.
import type { GitHubClient } from './github.ts';
import type { Ledger } from './ledger.ts';

export const ACCEPTANCE_ISSUE = 9;
export const ENVIRONMENT = 'release';
export const TARGETS = ['image', 'sdk', 'provider-testing'] as const;
export type Target = (typeof TARGETS)[number];
export type PackageTarget = Exclude<Target, 'image'>;
export type Blockers = Readonly<Record<Target, readonly string[]>>;

interface Rule {
  readonly type?: string;
}
interface Ruleset {
  readonly id?: number;
  readonly target?: string;
  readonly enforcement?: string;
  readonly rules?: readonly Rule[];
  readonly conditions?: {
    readonly ref_name?: {
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
    };
  };
}

/** Matches like GitHub does it for rulesets: `*` and `?` stop at a slash, `**` does not. */
export function matchesRef(pattern: string, ref: string): boolean {
  if (pattern === '~ALL') return true;
  const source = pattern.replace(/\*\*|[*?]|\[[^\]]*\]|[^*?[]+|\[/g, (part) => {
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    if (part === '?') return '[^/]';
    if (part.length > 1 && part.startsWith('[')) return part;
    return part.replace(/[.+^${}()|\\[\]]/g, '\\$&');
  });
  return new RegExp(`^${source}$`).test(ref);
}

/** Settings of the repository that no file in it can hold, and the acceptance of the MVP. */
export async function repositoryBlockers(github: GitHubClient): Promise<Blockers> {
  const everyone: string[] = [];
  const image: string[] = [];
  const confirm = async (list: string[], message: string, check: () => Promise<boolean>) => {
    let confirmed = false;
    try {
      confirmed = await check();
    } catch {
      // Not confirmed.
    }
    if (!confirmed) list.push(message);
  };

  await confirm(
    everyone,
    `Final acceptance, issue #${String(ACCEPTANCE_ISSUE)}, is not completed.`,
    async () => {
      const issue = (await github.get(`issues/${String(ACCEPTANCE_ISSUE)}`)) as
        { state?: string; state_reason?: string } | undefined;
      return issue?.state === 'closed' && issue.state_reason === 'completed';
    },
  );

  await confirm(everyone, 'The branch main is not protected.', async () => {
    const [branch, rules] = await Promise.all([
      github.get('branches/main'),
      github.get('rules/branches/main'),
    ]);
    if ((branch as { protected?: boolean } | undefined)?.protected === true) return true;
    return Array.isArray(rules) && (rules as Rule[]).some(({ type }) => type === 'pull_request');
  });

  await confirm(
    everyone,
    `The environment "${ENVIRONMENT}" is missing, is open to other branches than main, or waits for a person.`,
    async () => {
      const environment = (await github.get(`environments/${ENVIRONMENT}`)) as
        | {
            protection_rules?: Rule[];
            deployment_branch_policy?: {
              protected_branches?: boolean;
              custom_branch_policies?: boolean;
            } | null;
          }
        | undefined;
      const policy = environment?.deployment_branch_policy;
      if (!policy) return false;
      const rules = environment.protection_rules ?? [];
      if (rules.some(({ type }) => type === 'required_reviewers' || type === 'wait_timer'))
        return false;
      if (policy.protected_branches === true) return true;
      const branches = await github.list(`environments/${ENVIRONMENT}/deployment-branch-policies`, {
        key: 'branch_policies',
      });
      const allowed = branches as { name?: string; type?: string }[];
      return (
        allowed.length > 0 && allowed.every(({ name, type }) => name === 'main' && type !== 'tag')
      );
    },
  );

  await confirm(
    image,
    'No active ruleset keeps the tags of releases from being changed or deleted.',
    async () => {
      const rulesets = (await github.list('rulesets?includes_parents=true')) as Ruleset[];
      const samples = ['refs/tags/2026.12.26', 'refs/tags/2027.01.05.12'];
      for (const { id, target, enforcement } of rulesets) {
        if (target !== 'tag' || enforcement !== 'active') continue;
        const ruleset = (await github.get(`rulesets/${String(id)}`)) as Ruleset | undefined;
        const { include = [], exclude = [] } = ruleset?.conditions?.ref_name ?? {};
        const types = new Set((ruleset?.rules ?? []).map(({ type }) => type));
        const covered = samples.every(
          (ref) =>
            include.some((pattern) => matchesRef(pattern, ref)) &&
            !exclude.some((pattern) => matchesRef(pattern, ref)),
        );
        if (covered && types.has('update') && types.has('deletion')) return true;
      }
      return false;
    },
  );

  return { image: [...everyone, ...image], sdk: everyone, 'provider-testing': everyone };
}

/** What a commit itself says is in the way. It never gets better: a later commit has to say otherwise. */
export function recordedBlockers(ledger: Pick<Ledger, 'file'>, commit: string): Blockers {
  let recorded: Partial<Record<string, unknown>> = {};
  try {
    recorded = JSON.parse(ledger.file(commit, 'release/blockers.json') ?? '{}') as typeof recorded;
  } catch {
    // Reported below as a missing list.
  }
  const of = (target: Target): readonly string[] => {
    const list = recorded[target];
    return Array.isArray(list) && list.every((entry) => typeof entry === 'string')
      ? list
      : [`release/blockers.json has no list for "${target}".`];
  };
  return { image: of('image'), sdk: of('sdk'), 'provider-testing': of('provider-testing') };
}

export function mergeBlockers(...all: readonly Blockers[]): Blockers {
  const of = (target: Target) => [...new Set(all.flatMap((blockers) => blockers[target]))];
  return { image: of('image'), sdk: of('sdk'), 'provider-testing': of('provider-testing') };
}
