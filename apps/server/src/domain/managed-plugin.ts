import { AppError } from './errors.js';

export type PluginStoreMode = 'managed' | 'declarative';

/** Identifies the content of a plugin. Lowercase hexadecimal SHA-256 digests. */
export interface PluginDigests {
  readonly manifestSha256: string;
  readonly artifactSha256: string;
}

/**
 * Where an installed version came from. A record for the operator, never used to fetch anything.
 * It names a source without a URL, so there is no place for a credential or a signed link.
 */
export type PluginProvenance =
  | { readonly type: 'local' }
  | {
      readonly type: 'npm';
      /** Host name of the registry. */
      readonly registry: string;
      readonly package: string;
      readonly version: string;
      /** Subresource integrity of the package, `sha512-…`. */
      readonly integrity: string;
    }
  | {
      readonly type: 'github';
      /** `owner/name` */
      readonly repository: string;
      readonly tag: string;
      readonly asset: string;
      readonly assetSha256: string;
    };

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const PROVENANCE_FIELDS: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  local: {},
  npm: {
    registry: HOST,
    package: /^(?=.{1,214}$)(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/,
    version: /^\d[0-9A-Za-z.+-]{0,127}$/,
    integrity: /^sha512-[A-Za-z0-9+/]{86}==$/,
  },
  github: {
    repository: /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
    tag: /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,127}$/,
    asset: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/,
    assetSha256: /^[0-9a-f]{64}$/,
  },
};

/** Accepts exactly the documented fields. Anything else might carry something sensitive. */
export function isPluginProvenance(value: unknown): value is PluginProvenance {
  if (typeof value !== 'object' || value === null) return false;
  // A copy has only what will be written: own fields, not inherited ones or accessors of a class.
  const { type, ...rest } = { ...value } as Record<string, unknown>;
  if (typeof type !== 'string' || !Object.hasOwn(PROVENANCE_FIELDS, type)) return false;
  const fields = Object.entries(PROVENANCE_FIELDS[type] ?? {});
  return (
    Object.keys(rest).length === fields.length &&
    fields.every(([name, pattern]) => {
      const field = rest[name];
      return typeof field === 'string' && pattern.test(field);
    })
  );
}

/** One immutable version in the artifact store. */
export interface InstalledVersion extends PluginDigests {
  readonly version: string;
  /** Number of the change that stored the files. Part of the place where they are. */
  readonly generation: number;
  /** SDK range the manifest declares. */
  readonly sdk: string;
  readonly manifestBytes: number;
  readonly artifactBytes: number;
  readonly source: PluginProvenance;
  /** ISO 8601, UTC. */
  readonly installedAt: string;
}

/** What the operator wants of one plugin. Says nothing about what is running. */
export interface ManagedPlugin {
  /** Provider ID, as the manifest declares it. */
  readonly id: string;
  /** Whether the desired version is to run after the next start. */
  readonly enabled: boolean;
  readonly desiredVersion: string;
  /** The version to go back to: verified earlier, and still in the store. */
  readonly previousVersion: string | null;
  readonly versions: readonly InstalledVersion[];
}

/** Desired state of the whole store. */
export interface PluginState {
  readonly plugins: readonly ManagedPlugin[];
}

/** A version whose code a process has loaded. */
export interface ActivePlugin extends PluginDigests {
  readonly id: string;
  readonly version: string;
}

/**
 * What the operator wants of a plugin and what this process does with it, in one word. Derived from
 * both whenever it is asked for, and never stored. ADR 022 has the transitions.
 */
export type PluginLifecycleState =
  /** Nothing runs, and nothing will after the next start. */
  | 'disabled'
  /** Nothing serves, but the desired version will after the next start. */
  | 'activation-pending'
  /** The desired version runs and serves. */
  | 'active'
  /** Another version than the desired one runs, and serves until the next start. */
  | 'version-pending'
  /** Takes no new calls. Those that were running are being finished. */
  | 'draining'
  /** Takes no calls any more. Its code stays loaded until the next start. */
  | 'stopped';

export type PluginManagementReason =
  | 'PLUGINS_DECLARATIVE'
  /** The data directory or something in it cannot be used. */
  | 'STORE_UNAVAILABLE'
  /** It cannot be made sure that only one process uses the data directory. */
  | 'STORE_UNSUPPORTED'
  /** Another server uses the data directory, or this one has too many changes waiting or is stopping. */
  | 'STORE_BUSY'
  /** The data directory was replaced by another one while it was in use. Nothing was committed. */
  | 'LOCK_LOST'
  | 'LOCKFILE_INVALID'
  /** Written by a newer version, or for another way of managing plugins. */
  | 'LOCKFILE_UNSUPPORTED'
  /** There is a store, but the file that describes it is gone. */
  | 'LOCKFILE_MISSING'
  | 'BACKUP_INVALID'
  | 'PREFLIGHT_FAILED'
  | 'QUOTA_EXCEEDED'
  | 'DISK_FULL'
  | 'TOO_LARGE'
  | 'MANIFEST_INVALID'
  | 'SDK_INCOMPATIBLE'
  /** The files are not the ones the operator approved. */
  | 'DIGEST_MISMATCH'
  | 'NOT_APPROVED'
  | 'SOURCE_INVALID'
  /** What is in the store is missing or was changed. */
  | 'ARTIFACT_INVALID'
  | 'UNKNOWN_PLUGIN'
  | 'UNKNOWN_VERSION'
  /** The version is installed with other content. */
  | 'VERSION_CONFLICT'
  | 'VERSION_IN_USE'
  /** There is no version to go back to, or it is not the one that was named. */
  | 'ROLLBACK_UNAVAILABLE';

/** Raised by plugin management. Messages never contain a path, plugin content or a source URL. */
export class PluginManagementError extends AppError {
  readonly reason: PluginManagementReason;
  readonly pluginId: string | undefined;

  constructor(reason: PluginManagementReason, message: string, pluginId?: string) {
    super('PLUGIN_MANAGEMENT_FAILED', 'Plugin management failed', [
      `${pluginId ?? 'plugins'}: ${message} (${reason})`,
    ]);
    this.reason = reason;
    this.pluginId = pluginId;
  }
}
