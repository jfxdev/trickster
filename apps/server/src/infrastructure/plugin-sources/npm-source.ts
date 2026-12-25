import { z } from 'zod';
import type { ArtifactSource } from '../../application/plugins/acquisition/ports.js';
import {
  NPM_REGISTRY,
  parseArchiveDigest,
  PluginAcquisitionError,
  type NpmSelection,
} from '../../domain/plugin-acquisition.js';
import { isAllowedUrl } from '../scraper/target.js';
import type { RemoteClient } from './remote-client.js';

const versionSchema = z.object({
  name: z.string(),
  version: z.string(),
  dist: z.object({ tarball: z.string(), integrity: z.string().optional() }),
});

/**
 * Packages of the public registry. Only the archive is read: `package.json`, its scripts and its
 * dependencies have no meaning here, and npm itself is not involved.
 */
export function createNpmSource(client: RemoteClient): ArtifactSource<NpmSelection> {
  return {
    async acquire({ package: name, version }, call) {
      const described = versionSchema.safeParse(
        await client.json(
          {
            source: 'npm',
            host: NPM_REGISTRY,
            path: `/${name.replace('/', '%2F')}/${version}`,
            headers: { accept: 'application/json' },
          },
          call,
        ),
      );
      if (
        !described.success ||
        described.data.name !== name ||
        described.data.version !== version
      ) {
        throw new PluginAcquisitionError(
          'SOURCE_INVALID',
          'the registry did not describe the selected version',
        );
      }
      const { tarball, integrity = '' } = described.data.dist;
      // Several digests are allowed, but two of the same kind would leave open which one counts.
      const strong = integrity.split(/\s+/).filter((entry) => entry.startsWith('sha512-'));
      const [text = ''] = strong;
      const published = strong.length === 1 ? parseArchiveDigest(text) : undefined;
      if (published === undefined) {
        throw new PluginAcquisitionError(
          'INTEGRITY_MISSING',
          'the registry has no SHA-512 digest of the version',
        );
      }
      if (!URL.canParse(tarball) || !isAllowedUrl(new URL(tarball), [NPM_REGISTRY])) {
        throw new PluginAcquisitionError(
          'DESTINATION_REFUSED',
          'the registry keeps the version somewhere else',
        );
      }
      const bytes = await client.download(
        {
          source: 'npm',
          host: NPM_REGISTRY,
          path: new URL(tarball).pathname,
          headers: { accept: 'application/octet-stream' },
          redirectHosts: [],
        },
        call,
      );
      return {
        bytes,
        published,
        provenance: () => ({
          type: 'npm',
          registry: NPM_REGISTRY,
          package: name,
          version,
          integrity: text,
        }),
      };
    },
  };
}
