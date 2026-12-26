import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import type { ProviderManifestInput } from '@trickstarr/sdk';
import {
  createCounters,
  createPluginManager,
  createProviderCalls,
  DEFAULT_PLUGIN_STORE,
  DEFAULT_SEARCH,
  DRAIN_GRACE_MS,
  openFilesystemPluginStore,
  PluginManagementError,
  type ActivePlugin,
  type InstallRequest,
  type PluginPackage,
  type PluginRuntime,
  type PluginStore,
  type PluginStoreLimits,
} from '@trickstarr/server';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import { createFakeExecutor, type FakeProvider } from '../../../../tests/support/fake-executor.js';
import { sha256 } from '../../../../tests/support/plugin-directory.js';
import { sampleManifestInput } from '../../../../tests/support/sample-provider.js';

/** Synthetic plugins record that they ran, so tests can prove that one did not. */
const runs = globalThis as { managedPluginRuns?: string[] };
export const executed = (): readonly string[] => (runs.managedPluginRuns ??= []);
export const forgetRuns = (): void => {
  runs.managedPluginRuns = [];
};

export function pluginPackage(
  overrides: Partial<ProviderManifestInput> = {},
  extra = '',
): PluginPackage & { readonly digests: { manifestSha256: string; artifactSha256: string } } {
  const manifest = Buffer.from(JSON.stringify({ ...sampleManifestInput, ...overrides }));
  const { id, version } = { ...sampleManifestInput, ...overrides };
  // A nonce, because Node.js runs a module only once per distinct content.
  const artifact = Buffer.from(`// ${extra}
(globalThis.managedPluginRuns ??= []).push(${JSON.stringify(`${id}@${version}`)});
export default { manifest: ${manifest.toString()}, search() {}, resolve() {}, health() {} };`);
  const digests = { manifestSha256: sha256(manifest), artifactSha256: sha256(artifact) };
  return { manifest, artifact, digests };
}

export function installRequest(
  overrides: Partial<ProviderManifestInput> = {},
  extra = '',
): InstallRequest {
  const { manifest, artifact } = pluginPackage(overrides, extra);
  return {
    files: { manifest, artifact },
    source: { type: 'local' },
    approval: { trusted: true },
  };
}

/** A temporary data directory. Every `open` stands for a process of its own, which starts after the last has ended. */
export function dataDirectory() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-data-')));
  const root = join(base, 'data');
  mkdirSync(root);
  const clock = createFakeClock();
  let owner: PluginStore | undefined;
  return {
    /** Holds the data directory; a place for files outside it. */
    base,
    root,
    clock,
    lockfile: join(root, 'plugins.lock.json'),
    async open({
      active = [],
      behavior = {},
      limits = {},
      sdkVersion,
    }: {
      active?: readonly ActivePlugin[];
      /** What every active plugin does. */
      behavior?: Omit<FakeProvider, 'manifest' | 'enabled'>;
      limits?: Partial<PluginStoreLimits>;
      sdkVersion?: string;
    } = {}) {
      const logger = createFakeLogger();
      await owner?.close();
      const store = await openFilesystemPluginStore({ directory: root, logger });
      owner = store;
      const executor = createFakeExecutor(
        ...active.map(({ id, version }) => ({ ...behavior, manifest: { id, version } })),
      );
      const calls = createProviderCalls({
        executor,
        clock,
        instrumentation: createCounters(),
        limits: DEFAULT_SEARCH,
      });
      const runtime: PluginRuntime = {
        providers: () => executor.providers(),
        drain: (id) => executor.drain(id, DRAIN_GRACE_MS),
      };
      const manager = createPluginManager({
        store,
        active,
        runtime,
        limits: { ...DEFAULT_PLUGIN_STORE, ...limits },
        hasher: contentHasher,
        clock,
        logger,
        ...(sdkVersion === undefined ? {} : { sdkVersion }),
      });
      return { store, manager, logger, calls, runtime, executor };
    },
    /** The last process has died, so it closes nothing. Whoever calls this has to free its lock. */
    abandon: () => {
      owner = undefined;
    },
    /** Paths of all files. */
    files: () =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)))
        .sort(),
    state: () => JSON.parse(readFileSync(join(root, 'plugins.lock.json'), 'utf8')) as unknown,
    remove: () => {
      void owner?.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** The reason of an expected rejection. */
export async function reasonOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PluginManagementError)) throw new Error(`unexpected: ${String(error)}`);
  return error.reason;
}
