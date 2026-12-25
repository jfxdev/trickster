import { MAX_ARCHIVE_BYTES } from '../../application/plugins/acquisition/limits.js';
import type { ArtifactSource } from '../../application/plugins/acquisition/ports.js';
import { PluginAcquisitionError, type LocalSelection } from '../../domain/plugin-acquisition.js';
import { abortable } from '../scraper/dialer.js';

/** An archive that the operator sends. Its name is not recorded, and there is no path to give. */
export const localSource: ArtifactSource<LocalSelection> = Object.freeze({
  async acquire({ content }: LocalSelection, { signal }: { readonly signal: AbortSignal }) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const add = (chunk: Uint8Array) => {
      size += chunk.byteLength;
      if (size > MAX_ARCHIVE_BYTES) {
        throw new PluginAcquisitionError('TOO_LARGE', 'the archive is larger than is allowed');
      }
      chunks.push(chunk);
    };
    if (content instanceof Uint8Array) {
      add(content);
    } else {
      const upload = content[Symbol.asyncIterator]();
      let complete = false;
      try {
        for (;;) {
          const next = await abortable(upload.next(), signal);
          if (next.done === true) break;
          add(next.value);
        }
        complete = true;
      } catch (error) {
        if (error instanceof PluginAcquisitionError) throw error;
        throw new PluginAcquisitionError('SOURCE_UNAVAILABLE', 'the upload was interrupted');
      } finally {
        // Not awaited: an upload that has stalled would not answer.
        if (!complete) void upload.return?.().catch(() => undefined);
      }
    }
    // A copy, so nobody can change it between two checks.
    return {
      bytes: Buffer.concat(chunks, size),
      published: undefined,
      provenance: () => ({ type: 'local' as const }),
    };
  },
});
