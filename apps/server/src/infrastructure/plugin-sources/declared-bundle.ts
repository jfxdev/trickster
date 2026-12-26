import { join } from 'node:path';
import { MAX_ARCHIVE_BYTES } from '../../application/plugins/acquisition/limits.js';
import { PluginAcquisitionError, type LocalSelection } from '../../domain/plugin-acquisition.js';
import {
  FileProblem,
  isSafeRelativePath,
  readCanonicalFile,
  resolveRoot,
} from '../plugins/confined-file.js';

/** Reads one archive named by the mounted configuration, below the operator's bundle directory. */
export async function readLocalBundle(
  directory: string | undefined,
  path: string,
): Promise<LocalSelection> {
  if (!isSafeRelativePath(path)) {
    throw new PluginAcquisitionError(
      'SELECTION_INVALID',
      'the bundle path must be relative to the bundle directory',
    );
  }
  try {
    const root = await resolveRoot(directory);
    const content = await readCanonicalFile(
      join(root, path),
      'the local bundle',
      MAX_ARCHIVE_BYTES,
    );
    return { type: 'local', content };
  } catch (error) {
    if (!(error instanceof FileProblem)) throw error;
    throw new PluginAcquisitionError(
      error.code === 'TOO_LARGE' ? 'TOO_LARGE' : 'SOURCE_UNAVAILABLE',
      'the local bundle cannot be read',
    );
  }
}
