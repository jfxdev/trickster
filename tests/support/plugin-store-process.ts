// A process of its own that works on a plugin store, for tests/integration/plugin-store.test.ts.
// Usage: node <bundle> <data directory> <plugin ID> [version | hold]. Waits until it owns the store, installs five
// versions and reports each. Stops while it is storing the given version, reports `ready` and waits for a signal.
// With `hold` it tries only once, starts a program that outlives it, reports that one's process ID and waits.
// Imports the modules themselves, because the server's entry point leads to all of its libraries.
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { createPluginManager } from '../../apps/server/src/application/plugins/create-plugin-manager.js';
import type { PluginStore } from '../../apps/server/src/application/plugins/plugin-store.js';
import { DEFAULT_PLUGIN_STORE } from '../../apps/server/src/application/plugins/settings.js';
import { PluginManagementError } from '../../apps/server/src/domain/managed-plugin.js';
import { contentHasher } from '../../apps/server/src/infrastructure/content-hasher.js';
import { openFilesystemPluginStore } from '../../apps/server/src/infrastructure/plugin-store/filesystem-plugin-store.js';
import { systemClock } from '../../apps/server/src/infrastructure/system-clock.js';
import { sampleManifestInput } from './sample-provider.js';

const [, , directory = '', id = '', stopAt] = process.argv;
const silent = () => undefined;
const logger = { debug: silent, info: silent, warn: silent, error: silent };
const open = async (): Promise<PluginStore> => {
  try {
    return await openFilesystemPluginStore({ directory, logger });
  } catch (error) {
    if (!(error instanceof PluginManagementError) || error.reason !== 'STORE_BUSY') throw error;
    if (stopAt === 'hold') process.exit(3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return open();
  }
};
const store = await open();
if (stopAt === 'hold') {
  const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  process.stdout.write(`${String(child.pid)}\n`);
  await new Promise(() => setTimeout(() => undefined, 60_000));
}
/** Hands over an artifact that is never read. By then the manifest has been written. */
const stopping: PluginStore = {
  ...store,
  update: (change) =>
    store.update(async (state, generation) => {
      const next = await change(state, generation);
      if (next?.add?.version.version !== stopAt || next?.add === undefined) return next;
      const { manifest } = next.add.files;
      const files = {
        manifest,
        get artifact(): Uint8Array {
          writeSync(1, 'ready\n');
          // A stopped process needs a moment to stop, and one that goes on must not wait for long.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
          return next.add?.files.artifact ?? new Uint8Array();
        },
      };
      return { ...next, add: { ...next.add, files } };
    }),
};
const manager = createPluginManager({
  store: stopping,
  active: [],
  runtime: { providers: () => [], drain: () => Promise.resolve() },
  limits: DEFAULT_PLUGIN_STORE,
  hasher: contentHasher,
  clock: systemClock,
  logger,
});

for (let patch = 0; patch < 5; patch += 1) {
  const version = `1.0.${String(patch)}`;
  await manager.install({
    files: {
      manifest: Buffer.from(JSON.stringify({ ...sampleManifestInput, id, version })),
      artifact: Buffer.from(`throw new Error('must not run'); // ${'x'.repeat(1_000_000)}`),
    },
    source: { type: 'local' },
    approval: { trusted: true },
  });
  process.stdout.write(`${version}\n`);
}
await manager.close();
