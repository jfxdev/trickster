import type { Clock, Logger } from '@trickster/sdk';
import { createPluginAcquisition } from './application/plugins/acquisition/create-plugin-acquisition.js';
import type { PluginAcquisition } from './application/plugins/acquisition/plugin-acquisition.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { archiveReader } from './infrastructure/plugin-sources/archive-reader.js';
import { createArtifactSources } from './infrastructure/plugin-sources/artifact-sources.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

export interface AcquisitionStartupOptions {
  /** Stores what has been acquired. Must stay open until the acquisition has been closed. */
  readonly manager: PluginManager;
  /** Test substitutes for the network. */
  readonly network?: NetworkOverrides | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

/** Lets an operator get plugins from elsewhere. Starting it contacts nobody. */
export function createAcquisition(options: AcquisitionStartupOptions): PluginAcquisition {
  const { manager, network: { io, ca } = {}, clock, logger } = options;
  return createPluginAcquisition({
    sources: createArtifactSources({
      clock,
      logger,
      ...(io === undefined ? {} : { io }),
      ...(ca === undefined ? {} : { ca }),
    }),
    archives: archiveReader,
    manager,
    hasher: contentHasher,
    clock,
    logger,
  });
}
