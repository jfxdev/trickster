import type { ProviderLoader } from '../../application/ports.js';
import type { PluginSource } from '../../domain/plugin.js';
import { discoverPluginFiles } from './discover-plugin-files.js';
import { importArtifact } from './import-artifact.js';

/**
 * Finds the allowed plugins in a local directory, which may be read-only. All of them are verified
 * before the first candidate is returned, so one bad plugin means that none runs.
 */
export function directoryProviderLoader(source: PluginSource): ProviderLoader {
  return Object.freeze({
    discover: () =>
      discoverPluginFiles(source, (plugin) => ({
        origin: `plugin:${plugin.id}`,
        manifest: plugin.manifest,
        load: () => importArtifact(plugin),
      })),
  });
}
