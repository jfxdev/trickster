import type { ProviderCandidate, ProviderLoader } from '../../application/ports.js';
import { PluginError, type PluginProblem, type PluginSource } from '../../domain/plugin.js';
import { FileProblem, resolveRoot } from './confined-file.js';
import { importArtifact } from './import-artifact.js';
import { verifyPlugin } from './verify-plugin.js';

function problemOf(error: unknown, pluginId?: string): PluginProblem {
  if (!(error instanceof FileProblem)) throw error;
  const { code, message } = error;
  return { code, message, ...(pluginId === undefined ? {} : { pluginId }) };
}

async function discover({ directory, allow }: PluginSource): Promise<ProviderCandidate[]> {
  if (allow.length === 0) return [];
  const root = await resolveRoot(directory).catch((error: unknown) => {
    throw new PluginError([problemOf(error)]);
  });

  const problems: PluginProblem[] = [];
  const candidates: ProviderCandidate[] = [];
  const seen = new Set<string>();
  for (const pin of allow) {
    const { id } = pin;
    if (seen.has(id)) {
      problems.push({ code: 'DUPLICATE_ID', pluginId: id, message: 'is allowed more than once' });
      continue;
    }
    seen.add(id);
    try {
      const plugin = await verifyPlugin(root, pin);
      candidates.push({
        origin: `plugin:${id}`,
        manifest: plugin.manifest,
        load: () => importArtifact(plugin),
      });
    } catch (error) {
      problems.push(problemOf(error, id));
    }
  }
  if (problems.length > 0) throw new PluginError(problems);
  return candidates;
}

/**
 * Finds the allowed plugins in a local directory, which may be read-only. All of them are verified
 * before the first candidate is returned, so one bad plugin means that none runs.
 */
export function directoryProviderLoader(source: PluginSource): ProviderLoader {
  return Object.freeze({ discover: () => discover(source) });
}
