import type { ProviderDescription } from '../../application/ports.js';
import { PluginError, type PluginProblem, type PluginSource } from '../../domain/plugin.js';
import { FileProblem, resolveRoot } from './confined-file.js';
import { verifyPlugin, type VerifiedPlugin } from './verify-plugin.js';

function problemOf(error: unknown, pluginId?: string): PluginProblem {
  if (!(error instanceof FileProblem)) throw error;
  const { code, message } = error;
  return { code, message, ...(pluginId === undefined ? {} : { pluginId }) };
}

export async function discoverPluginFiles<T>(
  { directory, allow }: PluginSource,
  describe: (plugin: VerifiedPlugin) => T,
): Promise<T[]> {
  if (allow.length === 0) return [];
  const root = await resolveRoot(directory).catch((error: unknown) => {
    throw new PluginError([problemOf(error)]);
  });

  const problems: PluginProblem[] = [];
  const candidates: T[] = [];
  const seen = new Set<string>();
  for (const pin of allow) {
    const { id } = pin;
    if (seen.has(id)) {
      problems.push({ code: 'DUPLICATE_ID', pluginId: id, message: 'is allowed more than once' });
      continue;
    }
    seen.add(id);
    try {
      candidates.push(describe(await verifyPlugin(root, pin)));
    } catch (error) {
      problems.push(problemOf(error, id));
    }
  }
  if (problems.length > 0) throw new PluginError(problems);
  return candidates;
}

export function describePlugins(source: PluginSource): Promise<readonly ProviderDescription[]> {
  return discoverPluginFiles(source, ({ id, manifest }) => ({ origin: `plugin:${id}`, manifest }));
}
