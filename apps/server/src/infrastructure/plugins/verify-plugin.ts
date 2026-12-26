import { createHash } from 'node:crypto';
import { MAX_ARTIFACT_BYTES, MAX_MANIFEST_BYTES } from '../../application/plugins/settings.js';
import type { PluginPin } from '../../domain/plugin.js';
import { FileProblem, readConfinedFile } from './confined-file.js';

export const MANIFEST_FILE = 'manifest.json';
export const ARTIFACT_FILE = 'plugin.mjs';

export interface VerifiedPlugin {
  readonly id: string;
  /** Parsed JSON that names the pinned ID. The registry still has to validate it. */
  readonly manifest: unknown;
  readonly manifestFile: Buffer;
  /** Exactly the bytes that were hashed. Run these; do not read the file again. */
  readonly artifact: Buffer;
}

function parseManifest(bytes: Buffer): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Parser messages quote the file, so they are not passed on.
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FileProblem('MANIFEST_MALFORMED', `${MANIFEST_FILE} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

/** Checks one plugin against its pin. Runs none of its code. Rejects with `FileProblem`. */
export async function verifyPlugin(root: string, pin: PluginPin): Promise<VerifiedPlugin> {
  const { id, path = id } = pin;
  const read = async (name: string, maxBytes: number, sha256: string): Promise<Buffer> => {
    const bytes = await readConfinedFile(root, path, name, maxBytes);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new FileProblem('DIGEST_MISMATCH', `${name} does not match its pinned digest`);
    }
    return bytes;
  };

  const manifestFile = await read(MANIFEST_FILE, MAX_MANIFEST_BYTES, pin.manifestSha256);
  const manifest = parseManifest(manifestFile);
  if (manifest['id'] !== id) {
    throw new FileProblem('ID_MISMATCH', `${MANIFEST_FILE} declares another provider ID`);
  }
  if (pin.version !== undefined && manifest['version'] !== pin.version) {
    throw new FileProblem('VERSION_MISMATCH', `${MANIFEST_FILE} declares another version`);
  }
  const artifact = await read(ARTIFACT_FILE, MAX_ARTIFACT_BYTES, pin.artifactSha256);
  return Object.freeze({ id, manifest, manifestFile, artifact });
}
