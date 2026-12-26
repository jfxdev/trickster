import {
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type ProviderManifest,
} from '@trickstarr/sdk';
import {
  PluginManagementError,
  type PluginDigests,
  type PluginManagementReason,
} from '../../domain/managed-plugin.js';
import type { ContentHasher } from '../ports.js';
import type { PluginPackage } from './plugin-store.js';
import { MAX_ARTIFACT_BYTES, MAX_MANIFEST_BYTES } from './settings.js';

export interface InspectedPackage extends PluginDigests {
  readonly manifest: ProviderManifest;
  readonly manifestBytes: number;
  readonly artifactBytes: number;
}

/** A version is also a directory name, and SemVer has no limit on its length. */
export const MAX_VERSION_LENGTH = 100;
export const MAX_SDK_RANGE_LENGTH = 200;

function fail(reason: PluginManagementReason, message: string, pluginId?: string): never {
  throw new PluginManagementError(reason, message, pluginId);
}

function parseManifest(bytes: Uint8Array): ProviderManifest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Parser messages quote the file, so they are not passed on.
    return fail('MANIFEST_INVALID', 'the manifest is not JSON');
  }
  const parsed = providerManifestSchema.safeParse(value);
  if (!parsed.success) {
    const fields = new Set(parsed.error.issues.map(({ path }) => path.join('.') || 'manifest'));
    return fail('MANIFEST_INVALID', `the manifest is invalid: ${[...fields].join(', ')}`);
  }
  return parsed.data;
}

/** Checks everything that can be known about a package without running its code. */
export function inspectPackage(
  { manifest: manifestFile, artifact }: PluginPackage,
  hasher: ContentHasher,
  sdkVersion = SDK_VERSION,
): InspectedPackage {
  if (manifestFile.byteLength > MAX_MANIFEST_BYTES) fail('TOO_LARGE', 'the manifest is too large');
  if (artifact.byteLength > MAX_ARTIFACT_BYTES) fail('TOO_LARGE', 'the artifact is too large');
  if (artifact.byteLength === 0) fail('ARTIFACT_INVALID', 'the artifact is empty');

  const manifest = parseManifest(manifestFile);
  const { id, version, sdk } = manifest;
  if (version.length > MAX_VERSION_LENGTH) {
    fail('MANIFEST_INVALID', 'the version is too long', id);
  }
  if (sdk.length > MAX_SDK_RANGE_LENGTH) {
    fail('MANIFEST_INVALID', 'the SDK range is too long', id);
  }
  if (!isSdkCompatible(sdk, sdkVersion)) {
    fail('SDK_INCOMPATIBLE', `requires SDK "${sdk}", this server provides ${sdkVersion}`, id);
  }
  return Object.freeze({
    manifest,
    manifestSha256: hasher.sha256(manifestFile),
    artifactSha256: hasher.sha256(artifact),
    manifestBytes: manifestFile.byteLength,
    artifactBytes: artifact.byteLength,
  });
}
