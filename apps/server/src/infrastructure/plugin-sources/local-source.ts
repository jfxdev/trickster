import { MAX_ARCHIVE_BYTES } from '../../application/plugins/acquisition/limits.js';
import type { ArtifactSource } from '../../application/plugins/acquisition/ports.js';
import { PluginAcquisitionError, type LocalSelection } from '../../domain/plugin-acquisition.js';
import { abortable } from '../scraper/dialer.js';

const INITIAL_BYTES = 64 * 1024;
/** Pieces that may arrive before timers and other requests get their turn. */
const PIECES_PER_TURN = 64;

/**
 * Copies pieces into one buffer. Keeping the pieces would let many tiny ones use far more memory
 * than their content, and a sender that reuses its buffer would change them.
 */
function createCollector() {
  let buffer = Buffer.alloc(INITIAL_BYTES);
  let size = 0;
  return {
    add: (piece: Uint8Array): void => {
      const end = size + piece.byteLength;
      if (end > MAX_ARCHIVE_BYTES) {
        throw new PluginAcquisitionError('TOO_LARGE', 'the archive is larger than is allowed');
      }
      if (end > buffer.byteLength) {
        const larger = Buffer.alloc(Math.min(MAX_ARCHIVE_BYTES, Math.max(end, 2 * size)));
        buffer.copy(larger, 0, 0, size);
        buffer = larger;
      }
      buffer.set(piece, size);
      size = end;
    },
    bytes: (): Uint8Array => buffer.subarray(0, size),
  };
}

async function receive(
  content: AsyncIterable<Uint8Array>,
  add: (piece: Uint8Array) => void,
  signal: AbortSignal,
): Promise<void> {
  const upload = content[Symbol.asyncIterator]();
  let complete = false;
  try {
    for (let pieces = 1; ; pieces += 1) {
      const next = await abortable(upload.next(), signal);
      if (next.done === true) break;
      add(next.value);
      // Pieces that are always ready would otherwise keep even the deadline from being noticed.
      if (pieces % PIECES_PER_TURN === 0) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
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

/** An archive that the operator sends. Its name is not recorded, and there is no path to give. */
export const localSource: ArtifactSource<LocalSelection> = Object.freeze({
  async acquire({ content }: LocalSelection, { signal }: { readonly signal: AbortSignal }) {
    const collector = createCollector();
    if (content instanceof Uint8Array) collector.add(content);
    else await receive(content, collector.add, signal);
    return {
      bytes: collector.bytes(),
      published: undefined,
      provenance: () => ({ type: 'local' as const }),
    };
  },
});
