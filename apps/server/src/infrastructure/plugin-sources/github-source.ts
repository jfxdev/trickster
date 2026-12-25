import { z } from 'zod';
import { MAX_ARCHIVE_BYTES } from '../../application/plugins/acquisition/limits.js';
import type { ArtifactSource } from '../../application/plugins/acquisition/ports.js';
import {
  parseArchiveDigest,
  PluginAcquisitionError,
  type GithubSelection,
} from '../../domain/plugin-acquisition.js';
import type { RemoteClient } from './remote-client.js';

const API_HOST = 'api.github.com';
/** Where GitHub keeps the files of releases. It redirects there with a signed URL. */
const FILE_HOSTS = ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const API_VERSION = { 'x-github-api-version': '2022-11-28' };

const releaseSchema = z.object({
  tag_name: z.string(),
  assets: z.array(
    z.object({
      id: z.int().positive(),
      name: z.string(),
      state: z.string(),
      size: z.int().nonnegative(),
      // Files that were uploaded before the middle of 2025 have none.
      digest: z.string().nullish(),
    }),
  ),
});

/** Files attached to public releases. Never the source archives that GitHub makes itself. */
export function createGithubSource(client: RemoteClient): ArtifactSource<GithubSelection> {
  return {
    async acquire({ repository, tag, asset: name }, call) {
      const release = releaseSchema.safeParse(
        await client.json(
          {
            source: 'github',
            host: API_HOST,
            path: `/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
            headers: { accept: 'application/vnd.github+json', ...API_VERSION },
          },
          call,
        ),
      );
      if (!release.success || release.data.tag_name !== tag) {
        throw new PluginAcquisitionError(
          'SOURCE_INVALID',
          'GitHub did not describe the selected release',
        );
      }
      const asset = release.data.assets.find(
        (entry) => entry.name === name && entry.state === 'uploaded',
      );
      if (asset === undefined) {
        throw new PluginAcquisitionError('NOT_FOUND', 'the release has no such file');
      }
      if (asset.size > MAX_ARCHIVE_BYTES) {
        throw new PluginAcquisitionError('TOO_LARGE', 'the file is larger than is allowed');
      }
      const bytes = await client.download(
        {
          source: 'github',
          host: API_HOST,
          path: `/repos/${repository}/releases/assets/${String(asset.id)}`,
          headers: { accept: 'application/octet-stream', ...API_VERSION },
          redirectHosts: FILE_HOSTS,
        },
        call,
      );
      return {
        bytes,
        published: parseArchiveDigest(asset.digest),
        provenance: ({ sha256 }) => ({
          type: 'github',
          repository,
          tag,
          asset: name,
          assetSha256: sha256,
        }),
      };
    },
  };
}
