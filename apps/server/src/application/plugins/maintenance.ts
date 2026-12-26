import type { PluginState, PluginStoreMode } from '../../domain/managed-plugin.js';
import type { PluginSource } from '../../domain/plugin.js';

export interface PluginBackup {
  readonly bytes: NodeJS.ReadableStream;
  readonly size: number;
  readonly close: () => void;
}

/** Checks the providers that the next normal start would use, without importing them. */
export type PluginPreflight = (source: PluginSource, state: PluginState) => Promise<void>;

export interface LockfilePreflight {
  readonly lockfileVersion: number;
  readonly migrationAvailable: boolean;
}

/** Recovery operations run by the authenticated operator while external plugins are inactive. */
export interface PluginMaintenance {
  readonly mode: 'manual' | PluginStoreMode;
  readonly safeMode: boolean;
  readonly configVersion: number;
  readonly backupVersion: number;
  preflight(): Promise<LockfilePreflight>;
  readonly migrate: (() => Promise<void>) | undefined;
  readonly backup: (() => Promise<PluginBackup>) | undefined;
  readonly restore:
    ((input: AsyncIterable<Uint8Array>, signal: AbortSignal) => Promise<void>) | undefined;
}
