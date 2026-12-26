import type { InstalledVersion, PluginState } from '../../domain/managed-plugin.js';
import type { PluginSource } from '../../domain/plugin.js';

/**
 * The two files of a plugin, as an artifact source delivers them. Bytes rather than a path, so
 * that no caller can point the store at a file of its choice.
 */
export interface PluginPackage {
  readonly manifest: Uint8Array;
  readonly artifact: Uint8Array;
}

export interface PluginAddition {
  readonly id: string;
  /** Must have the generation of this change. */
  readonly version: InstalledVersion;
  readonly files: PluginPackage;
}

export interface PluginChange {
  /** The complete new state. */
  readonly state: PluginState;
  /** Content of a version of the new state that has to be stored first. */
  readonly add?: PluginAddition;
  /** The additions for a complete declarative reconciliation. */
  readonly additions?: readonly PluginAddition[];
  /** Checks the staged state after file promotion, before the lockfile refers to it. */
  readonly beforeCommit?: (source: PluginSource) => Promise<void>;
}

/**
 * Persistence of managed plugins, for the one process that owns it. Everybody else has to ask that process. Runs no
 * plugin code. Rejects with `PluginManagementError`.
 */
export interface PluginStore {
  /** The committed state. Writes nothing. */
  read(): Promise<PluginState>;
  /**
   * Makes one change, alone and completely or not at all. `change` gets the committed state and
   * returns the new one, or `undefined` to leave it. It must not call `update`. `generation` is the
   * number of this change, which no other change ever has.
   *
   * A rejection means that the change was not made, except for `STORE_UNAVAILABLE`, which can
   * also mean that the outcome is not known. `read` tells.
   */
  update(
    change: (
      state: PluginState,
      generation: number,
    ) => PluginChange | undefined | Promise<PluginChange | undefined>,
  ): Promise<PluginState>;
  /** Checks the stored files against their digests. */
  verify(id: string, version: InstalledVersion): Promise<void>;
  /** Removes what interrupted changes left behind. */
  recover(): Promise<void>;
  /**
   * Where the loader finds the plugins that are to run. It verifies them again. No change removes their files any
   * more, not even that of the plugin itself, until the store is opened the next time.
   */
  activate(state: PluginState): PluginSource;
  /** Refuses further changes, waits for the current one and lets another process own the store. */
  close(): Promise<void>;
}
