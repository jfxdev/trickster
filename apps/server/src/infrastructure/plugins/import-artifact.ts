import type { VerifiedPlugin } from './verify-plugin.js';

const IMPORT_TIMEOUT_MS = 10_000;

class PluginImportError extends Error {
  override readonly name = 'PluginImportError';
}

/**
 * Runs a verified plugin in this process and returns its default export.
 *
 * The module is imported from memory. What runs is what was verified, whatever has happened to the
 * file since, and relative or package imports have nothing to resolve against, so a bundle that is
 * not self-contained fails before any of it runs. **This is not a sandbox.**
 */
export async function importArtifact(
  { id, artifact }: Omit<VerifiedPlugin, 'manifestFile'>,
  timeoutMs = IMPORT_TIMEOUT_MS,
): Promise<unknown> {
  // Names the module in stack traces, which would otherwise repeat the whole bundle.
  const label = Buffer.from(`\n//# sourceURL=trickstarr-plugin:${id}\n`);
  const url = `data:text/javascript;base64,${Buffer.concat([artifact, label]).toString('base64')}`;

  let timer: NodeJS.Timeout | undefined;
  // A top-level `await` that never settles would otherwise hang startup.
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new PluginImportError('The plugin did not finish loading in time'));
    }, timeoutMs);
  });
  try {
    const module = (await Promise.race([import(url), expired])) as { readonly default?: unknown };
    return module.default;
  } catch (error) {
    // A module can throw anything.
    throw error instanceof Error ? error : new PluginImportError('The plugin threw a non-error');
  } finally {
    clearTimeout(timer);
  }
}
