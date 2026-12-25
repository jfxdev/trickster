// A process of its own that works on a plugin store, for tests/integration/plugin-store.test.ts.
// Usage: node <bundle> <data directory> <plugin ID>. Reports every change that has been made.
// Imports the modules themselves, because the server's entry point leads to all of its libraries.
import { createPluginManager } from '../../apps/server/src/application/plugins/create-plugin-manager.js';
import { DEFAULT_PLUGIN_STORE } from '../../apps/server/src/application/plugins/settings.js';
import { PluginManagementError } from '../../apps/server/src/domain/managed-plugin.js';
import { contentHasher } from '../../apps/server/src/infrastructure/content-hasher.js';
import { openFilesystemPluginStore } from '../../apps/server/src/infrastructure/plugin-store/filesystem-plugin-store.js';
import { systemClock } from '../../apps/server/src/infrastructure/system-clock.js';
import { sampleManifestInput } from './sample-provider.js';

const [, , directory = '', id = ''] = process.argv;
const silent = () => undefined;
const logger = { debug: silent, info: silent, warn: silent, error: silent };
const store = await openFilesystemPluginStore({ directory, clock: systemClock, logger });
const manager = createPluginManager({
  store,
  active: undefined,
  limits: DEFAULT_PLUGIN_STORE,
  hasher: contentHasher,
  clock: systemClock,
  logger,
});

for (let patch = 0; patch < 5;) {
  const version = `1.0.${String(patch)}`;
  try {
    await manager.install({
      files: {
        manifest: Buffer.from(JSON.stringify({ ...sampleManifestInput, id, version })),
        artifact: Buffer.from(`throw new Error('must not run'); // ${'x'.repeat(1_000_000)}`),
      },
      source: { type: 'local' },
      approval: { trusted: true },
    });
    process.stdout.write(`${version}\n`);
    patch += 1;
  } catch (error) {
    if (!(error instanceof PluginManagementError) || error.reason !== 'STORE_BUSY') throw error;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
