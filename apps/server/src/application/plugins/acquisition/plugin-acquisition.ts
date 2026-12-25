import type { PluginProvenance } from '../../../domain/managed-plugin.js';
import type { ArtifactSelection } from '../../../domain/plugin-acquisition.js';
import type { InspectedPackage } from '../inspect-package.js';
import type { PluginManagementStatus, TrustApproval } from '../plugin-manager.js';

/** Whether anybody besides the download itself vouches for the archive. */
export interface IntegrityReport {
  /** Lowercase hexadecimal. An approval has to name one of the two. */
  readonly sha256: string;
  /** The same in the form that npm uses, `sha512-…`. */
  readonly sha512: string;
  /**
   * `verified`: equals the digest that the source publishes. `absent`: the source publishes none.
   * It does not show that the source itself is honest.
   */
  readonly published: 'verified' | 'absent';
  /** `verified`: equals the digest that the operator expected. `absent`: none was given. */
  readonly expected: 'verified' | 'absent';
}

/** What has been acquired and checked. Plain data. */
export interface AcquisitionReport {
  readonly source: PluginProvenance;
  readonly archive: {
    readonly bytes: number;
    readonly unpackedBytes: number;
    readonly entries: number;
  };
  readonly integrity: IntegrityReport;
  /** Manifest, sizes and digests of the two files that would be installed. */
  readonly plugin: InspectedPackage;
}

/**
 * How a package relates to the store. `new`: the plugin is not installed. `new-version`: other
 * versions of it are. `installed`: exactly this content is. `conflict`: the version is installed
 * with other content, so installing would be refused.
 */
export type InstallationState = 'new' | 'new-version' | 'installed' | 'conflict';

export interface InstallationPreview extends AcquisitionReport {
  readonly installation: InstallationState;
}

export interface InstallationResult extends AcquisitionReport {
  readonly status: PluginManagementStatus;
}

/** The operator's decision to trust one archive. Only ever create it from a confirmation. */
export interface ArchiveApproval extends TrustApproval {
  /**
   * Digest of the approved archive: `sha512-…`, or hexadecimal SHA-256 with or without `sha256:`.
   * From the author or from a preview.
   */
  readonly archive: string;
}

export interface AcquisitionOptions {
  /** Ends the acquisition. An installation that has reached the store is completed regardless. */
  readonly signal?: AbortSignal;
}

export interface PreviewOptions extends AcquisitionOptions {
  /** Digest the operator expects, in the same forms as in an approval. */
  readonly expected?: string;
}

/**
 * Gets plugins from npm, GitHub or the operator and hands them to the plugin manager. Runs no
 * code, neither of the package nor of its dependencies, and changes nothing that is desired or
 * active.
 *
 * Does not check who is calling: adapters have to authenticate the operator. Rejects with
 * `PluginAcquisitionError`, and with `PluginManagementError` once the package itself is judged.
 */
export interface PluginAcquisition {
  /** Acquires and checks a package, for the operator to decide about. Keeps nothing. */
  preview(selection: ArtifactSelection, options?: PreviewOptions): Promise<InstallationPreview>;
  /**
   * Acquires and checks a package again and stores it, if it is the approved one. A preview is
   * not required. As always, a new plugin starts out disabled.
   */
  install(
    selection: ArtifactSelection,
    approval: ArchiveApproval,
    options?: AcquisitionOptions,
  ): Promise<InstallationResult>;
  /** Refuses new acquisitions, ends running ones and waits for them. */
  close(): Promise<void>;
}
