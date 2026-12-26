// Whether a commit has passed every gate, as the runs of candidate.yml tell.
import type { GitHubClient } from './github.ts';
import { groupBy } from './group.ts';

export type Validation = 'passed' | 'failed' | 'running' | 'missing';

export const WORKFLOW = 'candidate.yml';
/** The job that needs all gates. The run itself can end later, or fail at starting the release. */
export const ACCEPTED = 'Accepted';
const ATTEMPTS = 3;
const TITLE = /^Candidate ([0-9a-f]{40})$/;

interface Run {
  readonly id: number;
  readonly path?: string;
  readonly event?: string;
  readonly head_branch?: string;
  readonly head_sha?: string;
  readonly display_title?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
}

/** Only main's own workflow counts. A run on a branch or for a pull request proves nothing. */
function testedCommit(run: Run): string | undefined {
  if (run.head_branch !== 'main' || run.path?.split('@')[0] !== `.github/workflows/${WORKFLOW}`) {
    return undefined;
  }
  if (run.event === 'push') return run.head_sha;
  // Started for a commit by hand or by the release, the title names it, and the workflow writes the title.
  if (run.event === 'workflow_dispatch') return TITLE.exec(run.display_title ?? '')?.[1];
  return undefined;
}

export async function readValidations(
  github: GitHubClient,
): Promise<(commit: string) => Promise<Validation>> {
  const runs = (await github.list(`actions/workflows/${WORKFLOW}/runs?branch=main`, {
    key: 'workflow_runs',
    limit: 500,
  })) as Run[];
  const byCommit = groupBy(runs, testedCommit);

  const accepted = async (run: Run): Promise<boolean> => {
    if (run.status === 'completed' && run.conclusion === 'success') return true;
    const jobs = (await github.list(`actions/runs/${String(run.id)}/jobs`, { key: 'jobs' })) as {
      name?: string;
      conclusion?: string | null;
    }[];
    return jobs.some(({ name, conclusion }) => name === ACCEPTED && conclusion === 'success');
  };

  return async (commit) => {
    const own = byCommit.get(commit) ?? [];
    for (const run of own) if (await accepted(run)) return 'passed';
    if (own.some(({ status }) => status !== 'completed')) return 'running';
    // A cancelled run says nothing about the commit, so it is as good as none. But not forever.
    const undecided = own.every(({ conclusion }) =>
      ['cancelled', 'stale'].includes(conclusion ?? ''),
    );
    return undecided && own.length < ATTEMPTS ? 'missing' : 'failed';
  };
}
