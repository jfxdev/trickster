import { isExactVersion } from '@trickstarr/sdk';
import { AppError } from './errors.js';
import { isPluginProvenance } from './managed-plugin.js';

/** One package of the public npm registry. Ranges and tags such as `latest` are refused. */
export interface NpmSelection {
  readonly type: 'npm';
  readonly package: string;
  /** Exact version. */
  readonly version: string;
}

/** One file attached to one release on github.com. */
export interface GithubSelection {
  readonly type: 'github';
  /** `owner/name` */
  readonly repository: string;
  /** Tag of the release. `latest` is an ordinary tag here, not a search for the newest release. */
  readonly tag: string;
  /** Name of the file. */
  readonly asset: string;
}

/** What an operator can ask the server to download. It names a source and never a URL. */
export type RemoteSelection = NpmSelection | GithubSelection;

/** An archive the operator hands over. Content rather than a path, so no file can be asked for. */
export interface LocalSelection {
  readonly type: 'local';
  readonly content: Uint8Array | AsyncIterable<Uint8Array>;
}

export type ArtifactSelection = RemoteSelection | LocalSelection;

/** The only npm registry. Another one would need credentials or widen what can be reached. */
export const NPM_REGISTRY = 'registry.npmjs.org';

const ANY_INTEGRITY = `sha512-${'A'.repeat(86)}==`;
const ANY_SHA256 = '0'.repeat(64);

/**
 * Whether a value selects something to download. What could not be recorded as the origin of an
 * installed version cannot be selected either, so both follow the same rules.
 */
export function isRemoteSelection(value: unknown): value is RemoteSelection {
  if (typeof value !== 'object' || value === null) return false;
  const selection = { ...value } as Record<string, unknown>;
  switch (selection['type']) {
    case 'npm':
      return (
        !('registry' in selection || 'integrity' in selection) &&
        isPluginProvenance({
          ...selection,
          registry: NPM_REGISTRY,
          integrity: ANY_INTEGRITY,
        }) &&
        isExactVersion(selection['version'] as string)
      );
    case 'github':
      return (
        !('assetSha256' in selection) &&
        isPluginProvenance({ ...selection, assetSha256: ANY_SHA256 }) &&
        // Names a parent directory in a URL.
        !/\/\.\.?$/.test(selection['repository'] as string)
      );
    default:
      return false;
  }
}

export type DigestAlgorithm = 'sha256' | 'sha512';

/** Digest of a whole archive, in lowercase hexadecimal. */
export interface ArchiveDigest {
  readonly algorithm: DigestAlgorithm;
  readonly hex: string;
}

/**
 * Reads a digest in the forms in which authors publish them: plain hexadecimal SHA-256 as
 * `sha256sum` prints it, `sha256:…` as GitHub shows it, or `sha512-…` as npm does.
 */
export function parseArchiveDigest(text: unknown): ArchiveDigest | undefined {
  if (typeof text !== 'string') return undefined;
  const sha256 = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(text)?.[1];
  if (sha256 !== undefined) return { algorithm: 'sha256', hex: sha256.toLowerCase() };
  const sha512 = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(text)?.[1];
  if (sha512 === undefined) return undefined;
  return { algorithm: 'sha512', hex: Buffer.from(sha512, 'base64').toString('hex') };
}

export type PluginAcquisitionReason =
  /** Not a valid package, version, repository, tag, file name or digest. Nothing was requested. */
  | 'SELECTION_INVALID'
  /** No explicit approval that names the digest of the archive. Nothing was requested. */
  | 'NOT_APPROVED'
  /** Too many acquisitions at once. */
  | 'BUSY'
  | 'NOT_FOUND'
  | 'SOURCE_UNAVAILABLE'
  /** The source refused access or asked for a challenge. */
  | 'SOURCE_REFUSED'
  | 'RATE_LIMITED'
  /** The source answered with something other than its documented format. */
  | 'SOURCE_INVALID'
  /** The source led to a host or an address that is not allowed. */
  | 'DESTINATION_REFUSED'
  | 'TIMEOUT'
  | 'CANCELLED'
  /** The source publishes no digest that is good enough, although it always should. */
  | 'INTEGRITY_MISSING'
  /** The archive is not the one that was published or expected. */
  | 'DIGEST_MISMATCH'
  | 'TOO_LARGE'
  /** Not a readable `.tgz` file. */
  | 'ARCHIVE_INVALID'
  /** Contains links, devices, or names that lead elsewhere. */
  | 'ARCHIVE_UNSAFE'
  /** Does not contain exactly one plugin where it is expected. */
  | 'LAYOUT_INVALID';

/**
 * Raised until a package is handed to the plugin manager, which has errors of its own. Messages
 * never contain a URL, a name found in an archive or anything a source has sent.
 */
export class PluginAcquisitionError extends AppError {
  readonly reason: PluginAcquisitionReason;
  /** When it may work again, if the source said so or is being left alone. */
  readonly retryAfterMs: number | undefined;

  constructor(reason: PluginAcquisitionReason, message: string, retryAfterMs?: number) {
    super('PLUGIN_ACQUISITION_FAILED', 'Plugin acquisition failed', [`${message} (${reason})`]);
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
  }
}
