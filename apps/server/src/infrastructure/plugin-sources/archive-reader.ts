import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type {
  ArchiveReader,
  UnpackedArchive,
} from '../../application/plugins/acquisition/ports.js';
import { MAX_ARTIFACT_BYTES, MAX_MANIFEST_BYTES } from '../../application/plugins/settings.js';
import { PluginAcquisitionError } from '../../domain/plugin-acquisition.js';
import { ARTIFACT_FILE, MANIFEST_FILE } from '../plugins/verify-plugin.js';
import { readTar } from './tar.js';

const MAX_BYTES = new Map([
  [MANIFEST_FILE, MAX_MANIFEST_BYTES],
  [ARTIFACT_FILE, MAX_ARTIFACT_BYTES],
]);

const misplaced = () =>
  new PluginAcquisitionError(
    'LAYOUT_INVALID',
    `the archive must contain ${MANIFEST_FILE} and ${ARTIFACT_FILE} once, side by side`,
  );

async function findPlugin(source: AsyncIterable<Buffer>): Promise<UnpackedArchive> {
  const found = new Map<string, { readonly directory: string; readonly content: Buffer }>();
  const { entries, bytes } = await readTar(source, ({ segments, size }) => {
    const name = segments.at(-1) ?? '';
    const max = MAX_BYTES.get(name);
    // At the top, or in the one directory that `npm pack` and others put around everything.
    if (max === undefined || segments.length > 2) return undefined;
    if (found.has(name)) throw misplaced();
    if (size > max) throw new PluginAcquisitionError('TOO_LARGE', `${name} is too large`);
    const directory = segments.slice(0, -1).join('/');
    return (content) => found.set(name, { directory, content });
  });
  const manifest = found.get(MANIFEST_FILE);
  const artifact = found.get(ARTIFACT_FILE);
  if (manifest === undefined || manifest.directory !== artifact?.directory) throw misplaced();
  return {
    files: { manifest: manifest.content, artifact: artifact.content },
    entries,
    unpackedBytes: bytes,
  };
}

/** Reads `.tgz` files as a stream, so nothing is expanded further than it is allowed to be. */
export const archiveReader: ArchiveReader = Object.freeze({
  async read(archive: Uint8Array, signal: AbortSignal): Promise<UnpackedArchive> {
    try {
      return await pipeline(
        Readable.from([archive]),
        createGunzip({ chunkSize: 64 * 1024 }),
        (source: AsyncIterable<Buffer>) => findPlugin(source),
        { signal },
      );
    } catch (error) {
      if (error instanceof PluginAcquisitionError) throw error;
      if (signal.aborted) {
        throw new PluginAcquisitionError('CANCELLED', 'the acquisition was cancelled');
      }
      throw new PluginAcquisitionError('ARCHIVE_INVALID', 'the archive is not a valid .tgz file');
    }
  },
});
