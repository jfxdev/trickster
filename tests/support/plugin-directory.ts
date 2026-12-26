import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginPin } from '@trickstarr/server';

export const sha256 = (content: string | Uint8Array): string =>
  createHash('sha256').update(content).digest('hex');

/** A temporary plugin directory. Pins are computed from the content that was installed. */
export function pluginDirectory() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-plugins-')));
  const root = join(base, 'plugins');
  mkdirSync(root);
  return {
    /** Holds the plugin directory; a place for files outside it. */
    base,
    root,
    install(
      path: string,
      manifest: string | Uint8Array,
      artifact: string | Uint8Array,
      id = path,
    ): PluginPin {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, 'manifest.json'), manifest);
      writeFileSync(join(root, path, 'plugin.mjs'), artifact);
      return { id, path, manifestSha256: sha256(manifest), artifactSha256: sha256(artifact) };
    },
    remove: () => {
      rmSync(base, { recursive: true, force: true });
    },
  };
}
