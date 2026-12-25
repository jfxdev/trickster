import {
  PluginManagementError,
  type ActivePlugin,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginDigests,
  type PluginState,
} from '../../domain/managed-plugin.js';
import type { PluginStoreLimits } from './settings.js';

export const NO_PLUGINS: PluginState = Object.freeze({ plugins: Object.freeze([]) });

export function findPlugin(state: PluginState, id: string): ManagedPlugin {
  const plugin = state.plugins.find((entry) => entry.id === id);
  if (plugin === undefined) {
    // The ID is the caller's, so it is not repeated.
    throw new PluginManagementError('UNKNOWN_PLUGIN', 'the plugin is not installed');
  }
  return plugin;
}

export function findVersion(plugin: ManagedPlugin, version: string): InstalledVersion {
  const found = plugin.versions.find((entry) => entry.version === version);
  if (found === undefined) {
    throw new PluginManagementError('UNKNOWN_VERSION', 'the version is not installed', plugin.id);
  }
  return found;
}

export const sameContent = (a: PluginDigests, b: PluginDigests): boolean =>
  a.manifestSha256 === b.manifestSha256 && a.artifactSha256 === b.artifactSha256;

export function replacePlugin(state: PluginState, plugin: ManagedPlugin): PluginState {
  return { plugins: state.plugins.map((entry) => (entry.id === plugin.id ? plugin : entry)) };
}

/** Points an installed version to other files. */
export function replaceVersion(
  state: PluginState,
  id: string,
  version: InstalledVersion,
): PluginState {
  const plugin = findPlugin(state, id);
  const versions = plugin.versions.map((v) => (v.version === version.version ? version : v));
  return replacePlugin(state, { ...plugin, versions });
}

/** Adds a version that is not installed yet. Never removes an older one to make room. */
export function addVersion(
  state: PluginState,
  id: string,
  added: InstalledVersion,
  limits: PluginStoreLimits,
): PluginState {
  const quota = (message: string) => new PluginManagementError('QUOTA_EXCEEDED', message, id);
  const stored = state.plugins
    .flatMap(({ versions }) => versions)
    .reduce((sum, { manifestBytes, artifactBytes }) => sum + manifestBytes + artifactBytes, 0);
  if (stored + added.manifestBytes + added.artifactBytes > limits.maxTotalBytes) {
    throw quota('the plugin store is full');
  }

  const existing = state.plugins.find((entry) => entry.id === id);
  if (existing === undefined) {
    if (state.plugins.length >= limits.maxPlugins) throw quota('too many plugins are installed');
    const plugin: ManagedPlugin = {
      id,
      enabled: false,
      desiredVersion: added.version,
      previousVersion: null,
      versions: [added],
    };
    return { plugins: [...state.plugins, plugin] };
  }
  if (existing.versions.length >= limits.maxVersionsPerPlugin) {
    throw quota('too many versions of the plugin are installed');
  }
  return replacePlugin(state, { ...existing, versions: [...existing.versions, added] });
}

/**
 * Makes another installed version the desired one. The version to go back to is the one that is
 * running, if there is one, because it is known to work; otherwise the one desired until now.
 */
export function selectVersion(
  plugin: ManagedPlugin,
  target: string,
  running: string | undefined,
): ManagedPlugin {
  const previous = [running ?? plugin.desiredVersion, plugin.previousVersion].find(
    (version) =>
      version !== null &&
      version !== target &&
      plugin.versions.some((installed) => installed.version === version),
  );
  return { ...plugin, desiredVersion: target, previousVersion: previous ?? null };
}

/**
 * Goes back to the version before the desired one. The version that is left is not remembered as one
 * to go back to, because it is the one that did not work. `undefined` if this has been done already.
 */
export function rollBack(plugin: ManagedPlugin, target: string): ManagedPlugin | undefined {
  if (plugin.desiredVersion === target) return undefined;
  if (plugin.previousVersion !== target) {
    throw new PluginManagementError(
      'ROLLBACK_UNAVAILABLE',
      plugin.previousVersion === null
        ? 'there is no version to go back to'
        : 'this is not the version to go back to',
      plugin.id,
    );
  }
  return { ...plugin, desiredVersion: target, previousVersion: null };
}

/** What has to run for the state to be in effect. */
export function activationOf({ plugins }: PluginState): readonly ActivePlugin[] {
  return plugins
    .filter(({ enabled }) => enabled)
    .map((plugin) => {
      const { version, manifestSha256, artifactSha256 } = findVersion(
        plugin,
        plugin.desiredVersion,
      );
      return Object.freeze({ id: plugin.id, version, manifestSha256, artifactSha256 });
    });
}
