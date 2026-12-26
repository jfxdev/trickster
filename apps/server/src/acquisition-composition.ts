import type { Clock, Logger } from '@trickster/sdk';
import {
  createArtifactAcquisition,
  createPluginAcquisition,
} from './application/plugins/acquisition/create-plugin-acquisition.js';
import type { PluginAcquisition } from './application/plugins/acquisition/plugin-acquisition.js';
import { inspectPackage } from './application/plugins/inspect-package.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import type { DeclarativePlugin } from './application/plugins/reconcile-plugins.js';
import {
  parseArchiveDigest,
  PluginAcquisitionError,
  type ArtifactSelection,
} from './domain/plugin-acquisition.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { archiveReader } from './infrastructure/plugin-sources/archive-reader.js';
import { createArtifactSources } from './infrastructure/plugin-sources/artifact-sources.js';
import { readLocalBundle } from './infrastructure/plugin-sources/declared-bundle.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

interface ArtifactStartupOptions {
  /** Test substitutes for the network. */
  readonly network?: NetworkOverrides | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface AcquisitionStartupOptions extends ArtifactStartupOptions {
  /** Stores what has been acquired. Must stay open until the acquisition has been closed. */
  readonly manager: PluginManager;
}

function artifactOptions({ clock, logger, network: { io, ca } = {} }: ArtifactStartupOptions) {
  return {
    sources: createArtifactSources({
      clock,
      logger,
      ...(io === undefined ? {} : { io }),
      ...(ca === undefined ? {} : { ca }),
    }),
    archives: archiveReader,
    hasher: contentHasher,
    clock,
    logger,
  };
}

/** Lets an operator get plugins from elsewhere. Starting it contacts nobody. */
export function createAcquisition(options: AcquisitionStartupOptions): PluginAcquisition {
  return createPluginAcquisition({ ...artifactOptions(options), manager: options.manager });
}

export function createDeclarativeAcquisition(
  options: ArtifactStartupOptions,
  directory: string | undefined,
) {
  const artifacts = createArtifactAcquisition({
    ...artifactOptions(options),
    inspect: (files) => inspectPackage(files, contentHasher),
  });
  return {
    async acquire({ source, archiveDigest }: DeclarativePlugin) {
      const expected = parseArchiveDigest(archiveDigest);
      if (expected === undefined) {
        throw new PluginAcquisitionError(
          'NOT_APPROVED',
          'the declaration must pin an archive digest',
        );
      }
      const selection: ArtifactSelection =
        source.type === 'local' ? await readLocalBundle(directory, source.path) : source;
      return artifacts.get(selection, expected, undefined, (acquired) => Promise.resolve(acquired));
    },
    close: artifacts.close,
  };
}
