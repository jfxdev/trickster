import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createFakeClock, createFakeLogger } from '@trickster/provider-testing';
import type { ProviderManifestInput } from '@trickster/sdk';
import {
  createPluginManager,
  DEFAULT_PLUGIN_STORE,
  openFilesystemPluginStore,
  PluginManagementError,
  type ActivePlugin,
  type InstallRequest,
  type PluginPackage,
  type PluginStoreLimits,
} from '@trickster/server';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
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

/** A temporary data directory. Every manager stands for a process of its own. */
export function dataDirectory() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'trickster-data-')));
  const root = join(base, 'data');
  mkdirSync(root);
  const clock = createFakeClock();
  return {
    /** Holds the data directory; a place for files outside it. */
    base,
    root,
    clock,
    lockfile: join(root, 'plugins.lock.json'),
    async open({
      active,
      limits = {},
      sdkVersion,
      clock: own = clock,
    }: {
      active?: readonly ActivePlugin[];
      limits?: Partial<PluginStoreLimits>;
      sdkVersion?: string;
      clock?: typeof clock;
    } = {}) {
      const logger = createFakeLogger();
      const store = await openFilesystemPluginStore({ directory: root, clock: own, logger });
      const manager = createPluginManager({
        store,
        active,
        limits: { ...DEFAULT_PLUGIN_STORE, ...limits },
        hasher: contentHasher,
        clock: own,
        logger,
        ...(sdkVersion === undefined ? {} : { sdkVersion }),
      });
      return { store, manager, logger };
    },
    /** Paths of all files, without those of the lock. */
    files: () =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)))
        .filter((path) => !path.startsWith('plugins/lock/'))
        .sort(),
    state: () => JSON.parse(readFileSync(join(root, 'plugins.lock.json'), 'utf8')) as unknown,
    remove: () => {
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
