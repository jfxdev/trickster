import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  NPM_TARBALL_ROUTE,
  npmSelection,
  publishNpm,
  SOURCE_HOSTS,
} from '../../apps/server/tests/support/acquisition.js';
import { pluginArchive } from '../../apps/server/tests/support/archive.js';
import {
  startFixtureNetwork,
  type FixtureNetwork,
} from '../../apps/server/tests/support/fixture-network.js';
import {
  dataDirectory,
  executed,
  forgetRuns,
} from '../../apps/server/tests/support/plugin-store.js';
import { captureLogs, ENV } from '../support/env.js';

let network: FixtureNetwork;
let data: ReturnType<typeof dataDirectory>;
const started: Application[] = [];
beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
afterAll(() => network.close());
beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((application) => application.stop()));
  network.reset();
  data.remove();
});

async function start(mode: 'managed' | 'manual' = 'managed'): Promise<Application> {
  await started.pop()?.stop();
  const file = join(data.base, 'trickstarr.yaml');
  writeFileSync(file, 'version: 1\n');
  const application = await createApplication({
    env: {
      ...ENV,
      TRICKSTARR_CONFIG_FILE: file,
      TRICKSTARR_PLUGIN_MODE: mode,
      TRICKSTARR_DATA_DIR: data.root,
    },
    network: network.overrides,
    logDestination: captureLogs().destination,
  });
  started.push(application);
  return application;
}
function managed({ acquisition, plugins }: Application) {
  if (acquisition === undefined || plugins === undefined) throw new Error('not managed');
  return { acquisition, plugins };
}

describe('plugins from a source', () => {
  it('are previewed, approved, installed, enabled, and run after a restart without a network', async () => {
    publishNpm(network, pluginArchive({}, 'acquired'));
    const { acquisition, plugins } = managed(await start());
    const { integrity, plugin } = await acquisition.preview(npmSelection);
    const { status } = await acquisition.install(npmSelection, {
      trusted: true,
      archive: integrity.sha512,
      expected: plugin,
    });
    expect(status).toMatchObject({ restartRequired: false, plugins: [{ enabled: false }] });
    await expect(plugins.enable('sample')).resolves.toMatchObject({ restartRequired: true });
    expect(executed()).toEqual([]);

    network.reset();
    const { registry } = await start();
    expect(registry.list()).toMatchObject([{ enabled: true, manifest: { id: 'sample' } }]);
    expect(executed()).toEqual(['sample@1.0.0']);
    expect(network.connections).toEqual([]);
  });

  it('do not hold up a shutdown', async () => {
    publishNpm(network, pluginArchive());
    const stalled = new Promise<void>((resolve) => {
      network.routes.set(NPM_TARBALL_ROUTE, () => {
        resolve();
      });
    });
    const preview = managed(await start()).acquisition.preview(npmSelection);
    const ended = expect(preview).rejects.toMatchObject({ reason: 'CANCELLED' });
    await stalled;
    await started.pop()?.stop();
    await ended;
  });

  it('are not available when plugins are managed by hand', async () => {
    const application = await start('manual');
    expect(application.acquisition).toBeUndefined();
  });
});
