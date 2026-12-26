// Releases on GitHub. A published one is the sign that a version is complete.
import type { GitHubClient } from './github.ts';

interface Entry {
  readonly id: number;
  readonly tag_name: string;
  readonly draft: boolean;
  readonly upload_url: string;
}

export interface Asset {
  readonly name: string;
  readonly content: Uint8Array;
}

export interface Releases {
  /** Versions with a published release. */
  published(): Promise<ReadonlySet<string>>;
  /** What has changed since `previous`, from the titles of the pull requests. */
  notes(version: string, previous: string | undefined): Promise<string>;
  publish(release: {
    readonly version: string;
    readonly body: string;
    readonly assets: readonly Asset[];
    readonly latest: boolean;
  }): Promise<void>;
}

/** GitHub does not list more than this. */
export const LISTED = 10_000;

export function createReleases(github: GitHubClient): Releases {
  // GitHub finds drafts only in the list, not by their tag.
  const all = async () => {
    const entries = (await github.list('releases', { limit: LISTED })) as Entry[];
    // A version that is missing here would look unfinished and be released again.
    if (entries.length >= LISTED) throw new Error('There are more releases than GitHub lists');
    return entries;
  };
  return {
    async published() {
      return new Set((await all()).filter(({ draft }) => !draft).map((entry) => entry.tag_name));
    },
    async notes(version, previous) {
      const answer = (await github.send('POST', 'releases/generate-notes', {
        tag_name: version,
        ...(previous === undefined ? {} : { previous_tag_name: previous }),
      })) as { body: string };
      return answer.body;
    },
    async publish({ version, body, assets, latest }) {
      const existing = (await all()).filter((entry) => entry.tag_name === version);
      if (existing.some(({ draft }) => !draft)) return;
      // Left behind by an attempt that was interrupted, possibly with half of its files.
      for (const { id } of existing) await github.send('DELETE', `releases/${String(id)}`);
      // Complete before it is public, because a published release may not be changeable any more.
      const draft = (await github.send('POST', 'releases', {
        tag_name: version,
        name: version,
        body,
        draft: true,
      })) as Entry;
      for (const { name, content } of assets) await github.upload(draft.upload_url, name, content);
      await github.send('PATCH', `releases/${String(draft.id)}`, {
        draft: false,
        make_latest: latest ? 'true' : 'false',
      });
    },
  };
}
