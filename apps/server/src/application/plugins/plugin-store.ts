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

export interface PluginChange {
  /** The complete new state. */
  readonly state: PluginState;
  /** Content of a version of the new state that has to be stored first. */
  readonly add?: {
    readonly id: string;
    /** Must have the `generation` of this change. */
    readonly version: InstalledVersion;
    readonly files: PluginPackage;
  };
}

/** Persistence of managed plugins. Runs no plugin code. Rejects with `PluginManagementError`. */
export interface PluginStore {
  /** The committed state. Needs no lock and writes nothing. */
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
  /** Where the loader finds the plugins that are to run. It verifies them again. */
  source(state: PluginState): PluginSource;
  /** Refuses further changes and waits for the current one. */
  close(): Promise<void>;
}
