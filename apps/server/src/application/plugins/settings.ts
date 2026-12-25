export interface PluginStoreLimits {
  readonly maxPlugins: number;
  readonly maxVersionsPerPlugin: number;
  /** Size of all installed manifests and artifacts together. */
  readonly maxTotalBytes: number;
}

const MIB = 1024 * 1024;

export const DEFAULT_PLUGIN_STORE: PluginStoreLimits = Object.freeze({
  maxPlugins: 50,
  maxVersionsPerPlugin: 5,
  maxTotalBytes: 256 * MIB,
});

/** The most an operator may configure. */
export const PLUGIN_STORE_CEILINGS: PluginStoreLimits = Object.freeze({
  maxPlugins: 100,
  maxVersionsPerPlugin: 20,
  maxTotalBytes: 4096 * MIB,
});

/** Limits of one package. The loader enforces the same ones. */
export const MAX_MANIFEST_BYTES = 128 * 1024;
export const MAX_ARTIFACT_BYTES = 10 * MIB;
