import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApplication, type Application } from '@trickstarr/server';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  dataDirectory,
  executed,
  forgetRuns,
  installRequest,
  pluginPackage,
} from '../../apps/server/tests/support/plugin-store.js';
import { run, type Host } from '../../apps/server/src/run.js';
import { captureLogs, ENV } from '../support/env.js';
import { pluginDirectory } from '../support/plugin-directory.js';

let data: ReturnType<typeof dataDirectory>;
let logs: ReturnType<typeof captureLogs>;
const started: Application[] = [];
beforeEach(() => {
  data = dataDirectory();
  logs = captureLogs();
  forgetRuns();
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((application) => application.stop()));
  data.remove();
});

const environment = (config: object = {}): NodeJS.ProcessEnv => {
  const file = join(data.base, 'trickstarr.yaml');
  // JSON is valid YAML.
  writeFileSync(file, JSON.stringify({ version: 1, ...config }));
  return {
    ...ENV,
    TRICKSTARR_CONFIG_FILE: file,
    TRICKSTARR_PLUGIN_MODE: 'managed',
    TRICKSTARR_DATA_DIR: data.root,
  };
};
async function start(config: object = {}): Promise<Application> {
  const application = await createApplication({
    env: environment(config),
    scrapers: {
      create: () => {
        throw new Error('not used');
      },
    },
    logDestination: logs.destination,
  });
  started.push(application);
  return application;
}
async function restart(config: object = {}): Promise<Application> {
  await started.pop()?.stop();
  return start(config);
}
const managerOf = ({ plugins }: Application) => {
  if (plugins === undefined) throw new Error('not managed');
  return plugins;
};
const versions = ({ registry }: Application) =>
  registry.list().map(({ enabled, manifest }) => [manifest.id, manifest.version, enabled]);

describe('managed plugins', () => {
  // Distinct content, because Node.js runs equal modules only once.
  const request = (version: string, overrides: object = {}, extra = 'managed') =>
    installRequest({ version, ...overrides }, extra);

  it('run after they have been enabled and the server has been restarted, not before', async () => {
    const first = await start();
    expect(versions(first)).toEqual([]);
    await managerOf(first).install(request('1.0.0'));
    await expect(managerOf(first).enable('sample')).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ active: null }],
    });
    expect(versions(first)).toEqual([]);
    expect(executed()).toEqual([]);

    const second = await restart();
    expect(versions(second)).toEqual([['sample', '1.0.0', true]]);
    expect(second.sources()).toMatchObject([{ providerId: 'sample', health: 'healthy' }]);
    expect(executed()).toEqual(['sample@1.0.0']);
    await expect(managerOf(second).status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ active: { version: '1.0.0' }, pendingActivation: false }],
    });

    // Another version is only prepared, and the running one stays as it is.
    await managerOf(second).install(request('1.1.0'));
    await expect(managerOf(second).selectVersion('sample', '1.1.0')).resolves.toMatchObject({
      restartRequired: true,
    });
    expect(versions(second)).toEqual([['sample', '1.0.0', true]]);
    expect(executed()).toHaveLength(1);

    const third = await restart();
    expect(versions(third)).toEqual([['sample', '1.1.0', true]]);
    expect(executed()).toEqual(['sample@1.0.0', 'sample@1.1.0']);
  });

  it('do not run while they are disabled, not even as far as being read', async () => {
    const first = await start();
    await managerOf(first).install(request('1.0.0', {}, 'disabled'));
    const damaged = await managerOf(first).install(request('1.0.0', { id: 'damaged' }));
    const [version] = damaged.plugins[0]?.versions ?? [];
    rmSync(
      join(
        data.root,
        'plugins/artifacts/damaged/1.0.0',
        `${String(version?.generation)}-${String(version?.artifactSha256)}`,
      ),
      {
        recursive: true,
      },
    );
    const second = await restart();
    expect(versions(second)).toEqual([]);
    expect(executed()).toEqual([]);
    await expect(managerOf(second).status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ id: 'damaged' }, { id: 'sample' }],
    });
  });

  it.each(['manifest.json', 'plugin.mjs'])(
    'stop startup when %s has been changed, before any of them runs',
    async (name) => {
      const first = await start();
      for (const id of ['intact', 'sample']) {
        await managerOf(first).install(request('1.0.0', { id }, name));
        await managerOf(first).enable(id);
      }
      const parent = 'plugins/artifacts/sample/1.0.0';
      const [stored = ''] = readdirSync(join(data.root, parent));
      const file = join(parent, stored, name);
      rmSync(join(data.root, file));
      writeFileSync(join(data.root, file), '{"id":"sample"}');
      await expect(restart()).rejects.toMatchObject({
        code: 'PLUGINS_INVALID',
        problems: [{ code: 'DIGEST_MISMATCH', pluginId: 'sample' }],
      });
      expect(executed()).toEqual([]);
    },
  );

  it('take configuration and priority from the file, and only while they are installed', async () => {
    const configSchema = {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
      additionalProperties: false,
    };
    const first = await start({ providers: { sample: { config: { key: 'value' } } } });
    expect(logs.text()).toContain('not installed is ignored');
    await managerOf(first).install(request('1.0.0', { configSchema }));
    await managerOf(first).enable('sample');

    const providers = { sample: { priority: 5, config: { key: 'value' } } };
    const second = await restart({ providers });
    expect(second.registry.list()).toMatchObject([{ enabled: true, config: { key: 'value' } }]);
    expect(second.settings.providers).toMatchObject({ sample: { priority: 5 } });

    // As in manual mode, what is enabled has to be configured properly.
    await expect(restart()).rejects.toMatchObject({ code: 'PROVIDERS_INVALID' });
  });

  it('stop startup when the lockfile cannot be used', async () => {
    await managerOf(await start()).install(request('1.0.0'));
    await started.pop()?.stop();
    appendFileSync(data.lockfile, 'x');
    let text = '';
    let code: number | undefined;
    const host: Host = {
      env: environment(),
      once: () => undefined,
      exit: (value) => {
        code = value;
      },
      stderr: { write: (chunk) => (text += chunk) },
    };
    await run(host);
    expect(code).toBe(1);
    expect(JSON.parse(text)).toEqual({
      level: 'fatal',
      time: expect.any(String) as string,
      code: 'PLUGIN_MANAGEMENT_FAILED',
      issues: ['plugins: the lockfile is not JSON (LOCKFILE_INVALID)'],
    });
  });

  it('need a data directory', async () => {
    const env = { ...environment(), TRICKSTARR_DATA_DIR: join(data.base, 'nope') };
    await expect(createApplication({ env })).rejects.toMatchObject({ reason: 'STORE_UNAVAILABLE' });
  });

  it('belong to one server: a second one does not start, and the first one goes on', async () => {
    const first = await start();
    await managerOf(first).install(request('1.0.0'));
    await expect(start()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
    await expect(managerOf(first).enable('sample')).resolves.toBeDefined();
    const second = await restart();
    expect(versions(second)).toEqual([['sample', '1.0.0', true]]);
  });

  it('keep what runs until the next start, even if it is removed', async () => {
    const first = await start();
    await managerOf(first).install(request('1.0.0', {}, 'removed'));
    await managerOf(first).enable('sample');
    const second = await restart();
    const files = () => data.files().filter((path) => path.endsWith('plugin.mjs'));
    const before = files();
    await expect(managerOf(second).remove('sample')).resolves.toMatchObject({
      plugins: [],
      removed: [{ id: 'sample' }],
      restartRequired: true,
    });
    expect(files()).toEqual(before);
    expect(versions(second)).toEqual([['sample', '1.0.0', true]]);
    expect(versions(await restart())).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('let the next server have the store when one could not start', async () => {
    const first = await start();
    await managerOf(first).install(request('1.0.0', {}, 'broken'));
    await managerOf(first).enable('sample');
    const providers = { sample: { config: { unknown: true } } };
    await expect(restart({ providers })).rejects.toMatchObject({ code: 'PROVIDERS_INVALID' });
    const content = readFileSync(data.lockfile);
    writeFileSync(data.lockfile, 'broken');
    await expect(start()).rejects.toMatchObject({ reason: 'LOCKFILE_INVALID' });
    writeFileSync(data.lockfile, content);
    expect(versions(await start())).toEqual([['sample', '1.0.0', true]]);
  });

  it('cannot be changed once the server stops', async () => {
    const manager = managerOf(await start());
    await started.pop()?.stop();
    await expect(manager.install(request('1.0.0'))).rejects.toMatchObject({ reason: 'STORE_BUSY' });
  });

  it('are not combined with a loader that is passed in', async () => {
    const loader = { discover: () => Promise.resolve([]) };
    await expect(createApplication({ env: environment(), loader })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });
});

describe('manual plugins', () => {
  it('work as before and leave the data directory alone', async () => {
    const plugins = pluginDirectory();
    try {
      const { manifest, artifact } = pluginPackage({}, 'manual');
      const pin = plugins.install('sample', manifest, artifact);
      const env = environment({
        plugins: { allow: [pin] },
        providers: { sample: { enabled: true } },
      });
      const application = await createApplication({
        env: {
          ...env,
          TRICKSTARR_PLUGIN_MODE: 'manual',
          TRICKSTARR_PLUGIN_DIR: plugins.root,
        },
        logDestination: logs.destination,
      });
      started.push(application);
      expect(versions(application)).toEqual([['sample', '1.0.0', true]]);
      expect(application.plugins).toBeUndefined();
      expect(readdirSync(data.root)).toEqual([]);
    } finally {
      plugins.remove();
    }
  });
});

describe('processes that want the same store', () => {
  let script: string;
  beforeAll(async () => {
    const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    const { outputFiles } = await build({
      entryPoints: [source('../support/plugin-store-process.ts')],
      alias: {
        '@trickstarr/sdk': source('../../packages/sdk/src/index.ts'),
        '@trickstarr/provider-testing': source('../../packages/provider-testing/src/index.ts'),
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
    });
    script = outputFiles[0]?.text ?? '';
  });

  const launch = (id: string, ...stopAt: string[]) => {
    const child = spawn(process.execPath, ['--input-type=module', '-', data.root, id, ...stopAt], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    child.stdin.end(script);
    return { child, lines: createInterface({ input: child.stdout }), exit: once(child, 'exit') };
  };

  it('get it one after the other, and lose no change', async () => {
    const all = ['one', 'two', 'three'].map((id) => launch(id));
    for (const { exit } of all) await expect(exit).resolves.toEqual([0, null]);
    const { manager } = await data.open();
    const { plugins } = await manager.status();
    expect(plugins.map(({ id, versions: installed }) => [id, installed.length])).toEqual([
      ['one', 5],
      ['three', 5],
      ['two', 5],
    ]);
  });

  it('recover from one that was killed', async () => {
    for (let round = 0; round < 3; round += 1) {
      const { child, lines, exit } = launch(`p${String(round)}`, `1.0.${String(round + 1)}`);
      const reported: string[] = [];
      for await (const line of lines) {
        // It waits there, with half a package written.
        if (line === 'ready') child.kill('SIGKILL');
        else reported.push(line);
      }
      await expect(exit).resolves.toEqual([null, 'SIGKILL']);
      expect(reported).toHaveLength(round + 1);
      expect(readdirSync(join(data.root, 'plugins/staging'))).toHaveLength(1);

      // At once: the kernel has freed the lock.
      const { store } = await data.open();
      await store.recover();
      const { plugins } = await store.read();
      const plugin = plugins.find(({ id }) => id === `p${String(round)}`);
      expect(plugin?.versions.map(({ version }) => version).sort()).toEqual(reported);
      for (const version of plugin?.versions ?? []) await store.verify(plugin?.id ?? '', version);
      expect(readdirSync(join(data.root, 'plugins/staging'))).toEqual([]);
      await store.close();
    }
  });

  it('cannot take it from one that is suspended, however old its change is', async () => {
    const { child, lines, exit } = launch('slow', '1.0.0');
    const reported: string[] = [];
    let stopped: Promise<void> | undefined;
    for await (const line of lines) {
      if (line !== 'ready') {
        reported.push(line);
        continue;
      }
      child.kill('SIGSTOP');
      stopped = (async () => {
        // Long after the time that the process itself wanted to wait.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const files = data.files();
        await expect(data.open()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
        expect(data.files()).toEqual(files);
        expect(reported).toEqual([]);
        child.kill('SIGCONT');
      })();
    }
    await stopped;
    await expect(exit).resolves.toEqual([0, null]);
    const { store } = await data.open();
    const { plugins } = await store.read();
    expect(plugins[0]?.versions).toHaveLength(5);
    for (const version of plugins[0]?.versions ?? []) await store.verify('slow', version);
  });

  it('start at once: one of them wins, and its end frees the store although its child lives', async () => {
    const all = Array.from({ length: 4 }, () => launch('none', 'hold'));
    const outcomes = await Promise.all(
      all.map(async ({ child, lines, exit }) => {
        const [first] = (await Promise.race([once(lines, 'line'), exit])) as [string | number];
        return { child, exit, first };
      }),
    );
    const winners = outcomes.filter(({ first }) => typeof first === 'string');
    expect(winners).toHaveLength(1);
    expect(outcomes.filter(({ first }) => first === 3)).toHaveLength(3);
    const [winner] = winners;
    const grandchild = Number(winner?.first);
    try {
      await expect(data.open()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
      winner?.child.kill('SIGKILL');
      await winner?.exit;
      expect(process.kill(grandchild, 0)).toBe(true);
      await expect(data.open()).resolves.toBeDefined();
    } finally {
      process.kill(grandchild);
    }
  });
});
