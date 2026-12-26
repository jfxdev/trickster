import type {
  ActivePlugin,
  InstalledVersion,
  ManagedPlugin,
  PluginLifecycleState,
  PluginDigests,
  PluginProvenance,
} from '../../domain/managed-plugin.js';
import type { InspectedPackage } from './inspect-package.js';
import type { PluginPackage } from './plugin-store.js';

/**
 * The operator's decision to trust a plugin, which will run with all the rights of the server.
 * An adapter may only create it from an explicit confirmation.
 */
export interface TrustApproval {
  readonly trusted: true;
  /** Digests the operator expects. The installation fails if the files are others. */
  readonly expected?: PluginDigests;
}

export interface InstallRequest {
  readonly files: PluginPackage;
  readonly source: PluginProvenance;
  readonly approval: TrustApproval;
}

export interface VersionStatus extends InstalledVersion {
  /** Whether this server's SDK is in the range the plugin declares. */
  readonly compatible: boolean;
}

/** What this process does with a plugin whose code it has loaded. */
export interface PluginService {
  readonly state: PluginLifecycleState;
  /** Calls that are being waited for. */
  readonly activeCalls: number;
}

export interface RemovedPluginStatus extends ActivePlugin, PluginService {
  readonly state: 'draining' | 'stopped';
}

export interface ManagedPluginStatus extends ManagedPlugin, PluginService {
  readonly versions: readonly VersionStatus[];
  /** What this process runs; `null` if nothing. */
  readonly active: ActivePlugin | null;
  /** Whether a restart would change what runs or serves. */
  readonly pendingActivation: boolean;
}

export interface PluginManagementStatus {
  /** Ordered by ID. */
  readonly plugins: readonly ManagedPluginStatus[];
  /** Removed from the store, but loaded until the next start. */
  readonly removed: readonly RemovedPluginStatus[];
  /** Whether the desired state differs from what runs or serves. */
  readonly restartRequired: boolean;
}

/**
 * Manages installed plugins. Every operation makes one change to the **desired** state, completely or
 * not at all, and one after the other. No code is loaded or unloaded before the next start.
 *
 * The only effect on what runs: once a change that leaves a running plugin disabled or removed has been
 * stored, that plugin takes no new calls until the next start, even if it is enabled again. Operations do
 * not wait for the calls it is still finishing; `status` shows them. Repeating an operation is safe. See
 * ADR 022.
 *
 * Knows neither HTTP nor the command line, nor where packages come from. It does not check who is
 * calling: adapters have to authenticate the operator. Rejects with `PluginManagementError`.
 */
export interface PluginManager {
  status(): Promise<PluginManagementStatus>;
  /** Checks a package without storing or running it, for the operator to decide about. */
  inspect(files: PluginPackage): InspectedPackage;
  /**
   * Stores a version. A new plugin starts out disabled. For a plugin that is already installed the
   * version is added, and the desired one stays. Repeating an installation changes nothing, but
   * replaces files that have been damaged.
   */
  install(request: InstallRequest): Promise<PluginManagementStatus>;
  /** Verifies the desired version and lets it run after the next start. */
  enable(id: string): Promise<PluginManagementStatus>;
  /** Needs neither intact files nor a compatible version, so that every plugin can be disabled. */
  disable(id: string): Promise<PluginManagementStatus>;
  /**
   * Verifies an installed version and makes it the desired one: an update, or a step back to any
   * version. Remembers the one before. What runs goes on serving until the next start. With an
   * `approval` that names digests, only the version with that content is accepted.
   */
  selectVersion(
    id: string,
    version: string,
    approval?: TrustApproval,
  ): Promise<PluginManagementStatus>;
  /**
   * Verifies `previousVersion` and makes it the desired one, and remembers none to go back to.
   * `version` has to name it, so that a repeated request does not go back and forth.
   */
  rollback(id: string, version: string): Promise<PluginManagementStatus>;
  /** Removes a version that is neither desired, previous nor running. */
  removeVersion(id: string, version: string): Promise<PluginManagementStatus>;
  /** Removes a plugin with all its versions. The files of one that runs stay until the next start. */
  remove(id: string): Promise<PluginManagementStatus>;
  /** Refuses further changes, waits for the current one and gives up the store. */
  close(): Promise<void>;
}
