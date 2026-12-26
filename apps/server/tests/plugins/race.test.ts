import { cpSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { directoryProviderLoader } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginDirectory } from '../../../../tests/support/plugin-directory.js';

// Runs right after a path has been checked and before the file is opened.
const hook = vi.hoisted((): { afterCheck?: ((path: string) => void) | undefined } => ({}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    realpath: async (path: string) => {
      const result = await original.realpath(path);
      hook.afterCheck?.(path);
      return result;
    },
  };
});

let plugins: ReturnType<typeof pluginDirectory>;
beforeEach(() => {
  plugins = pluginDirectory();
});
afterEach(() => {
  hook.afterCheck = undefined;
  plugins.remove();
});

describe.runIf(process.platform === 'linux')('a directory swapped after the check', () => {
  it.each(['manifest.json', 'plugin.mjs'])(
    'is refused for %s, even with equal bytes',
    async (name) => {
      const pin = plugins.install('sample', '{"id":"sample"}', 'export default 1;');
      const directory = join(plugins.root, 'sample');
      const outside = join(plugins.base, 'outside');
      cpSync(directory, outside, { recursive: true });
      const loader = directoryProviderLoader({ directory: plugins.root, allow: [pin] });
      await expect(loader.discover()).resolves.toHaveLength(1);

      let swapped = false;
      hook.afterCheck = (path) => {
        if (swapped || !path.endsWith(name)) return;
        swapped = true;
        renameSync(directory, join(plugins.base, 'original'));
        symlinkSync(outside, directory);
      };

      await expect(loader.discover()).rejects.toMatchObject({
        problems: [{ code: 'UNSAFE_PATH', message: expect.stringContaining(name) as string }],
      });
      expect(swapped).toBe(true);
    },
  );
});
