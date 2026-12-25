import {
  MAX_ARCHIVE_ENTRIES,
  MAX_UNPACKED_BYTES,
} from '../../application/plugins/acquisition/limits.js';
import { PluginAcquisitionError } from '../../domain/plugin-acquisition.js';

const BLOCK = 512;
/** Of a long name or of extended attributes. */
const MAX_EXTENSION_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 512;

const invalid = (message: string) => new PluginAcquisitionError('ARCHIVE_INVALID', message);
const unsafe = (message: string) => new PluginAcquisitionError('ARCHIVE_UNSAFE', message);
const tooLarge = (message: string) => new PluginAcquisitionError('TOO_LARGE', message);

/** Reads exact amounts from a stream and never more than an archive may expand to. */
function createByteReader(source: AsyncIterable<Buffer>) {
  const chunks = source[Symbol.asyncIterator]();
  let chunk: Buffer = Buffer.alloc(0);
  let total = 0;

  const advance = async (): Promise<boolean> => {
    const next = await chunks.next();
    if (next.done === true) return false;
    chunk = next.value;
    total += chunk.byteLength;
    if (total > MAX_UNPACKED_BYTES) throw tooLarge('the archive expands to more than is allowed');
    return true;
  };
  const read = async (length: number, use: (part: Buffer) => void): Promise<void> => {
    for (let missing = length; missing > 0;) {
      if (chunk.byteLength === 0) {
        if (!(await advance())) throw invalid('the archive ends too early');
        continue;
      }
      const part = chunk.subarray(0, missing);
      chunk = chunk.subarray(part.byteLength);
      missing -= part.byteLength;
      use(part);
    }
  };

  return {
    total: () => total,
    async take(length: number): Promise<Buffer> {
      const parts: Buffer[] = [];
      await read(length, (part) => parts.push(part));
      return Buffer.concat(parts, length);
    },
    skip: (length: number) => read(length, () => undefined),
    /** Reads to the end, where only padding may be left. */
    async finish(): Promise<void> {
      do {
        if (!isZero(chunk)) throw invalid('the archive continues after its end');
      } while (await advance());
    },
  };
}

const isZero = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

function text(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  try {
    // A byte order mark is part of the name, as it is for other readers.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      end < 0 ? bytes : bytes.subarray(0, end),
    );
  } catch {
    throw unsafe('the archive contains a name that is not text');
  }
}

/** Plain octal only. The binary form exists for sizes that are refused anyway. */
function octal(field: Buffer): number {
  const digits = /^ *([0-7]+)[ \0]*$/.exec(field.toString('latin1'))?.[1];
  if (digits === undefined) throw invalid('the archive has a malformed header');
  return Number.parseInt(digits, 8);
}

interface Header {
  readonly name: string;
  readonly size: number;
  readonly type: string;
}

function parseHeader(block: Buffer): Header {
  const field = (start: number, length: number) => block.subarray(start, start + length);
  const magic = field(257, 8).toString('latin1');
  const posix = magic === 'ustar\x0000';
  if (!posix && magic !== 'ustar  \0') throw invalid('the archive is not a tar file');
  // The checksum counts its own field as spaces.
  const sum = block.reduce(
    (total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte),
    0,
  );
  if (sum !== octal(field(148, 8))) throw invalid('the archive has a damaged header');
  // GNU keeps other things where POSIX has the prefix.
  const prefix = posix ? text(field(345, 155)) : '';
  const name = text(field(0, 100));
  return {
    name: prefix === '' ? name : `${prefix}/${name}`,
    size: octal(field(124, 12)),
    type: field(156, 1).toString('latin1'),
  };
}

/** What an entry says about the next one, because it did not fit into its header. */
interface Extension {
  readonly name?: string;
  readonly size?: number;
}

/** Records of the form `<length> <key>=<value>\n`. */
function parseAttributes(data: Buffer): Extension {
  const attributes = new Map<string, Buffer>();
  for (let rest = data; rest.byteLength > 0;) {
    const digits = /^([1-9]\d{0,5}) /.exec(rest.toString('latin1', 0, 8))?.[1];
    const length = Number(digits);
    const record = digits === undefined ? undefined : rest.subarray(digits.length + 1, length);
    const separator = record?.indexOf('=') ?? -1;
    if (
      record === undefined ||
      length > rest.byteLength ||
      separator < 1 ||
      record.at(-1) !== 0x0a
    ) {
      throw invalid('the archive has malformed attributes');
    }
    const key = record.toString('latin1', 0, separator);
    if (attributes.has(key)) throw invalid('the archive has contradictory attributes');
    // Readers disagree about these, and no plugin needs them.
    if (key === 'linkpath' || key.startsWith('GNU.sparse.')) {
      throw unsafe('the archive contains a link or a sparse file');
    }
    attributes.set(key, record.subarray(separator + 1, -1));
    rest = rest.subarray(length);
  }
  const name = attributes.get('path');
  const size = attributes.get('size')?.toString('latin1');
  // `text` would end the name at a zero byte.
  if (name?.includes(0) === true) throw unsafe('the archive contains an unsafe name');
  if (size !== undefined && !/^\d+$/.test(size)) {
    throw invalid('the archive has malformed attributes');
  }
  return {
    ...(name === undefined ? {} : { name: text(name) }),
    ...(size === undefined ? {} : { size: Number(size) }),
  };
}

/** The parts of a relative name. Checked for every entry, although nothing is written to disk. */
function segmentsOf(name: string, isDirectory: boolean): readonly string[] {
  const segments = (isDirectory ? name.replace(/\/$/, '') : name).split('/');
  // `tar -C directory .` starts every name with this.
  if (segments[0] === '.') segments.shift();
  if (
    name.length > MAX_NAME_LENGTH ||
    // eslint-disable-next-line no-control-regex -- control characters are what this looks for
    /[\x00-\x1f\x7f\\]|^[A-Za-z]:/.test(name) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    (segments.length === 0 && !isDirectory)
  ) {
    throw unsafe('the archive contains an unsafe name');
  }
  return segments;
}

const isPending = ({ name, size }: Extension): boolean => name !== undefined || size !== undefined;

export interface TarEntry {
  /** Parts of the path, without `.` and `..`. */
  readonly segments: readonly string[];
  readonly size: number;
}

export interface TarSummary {
  readonly entries: number;
  readonly bytes: number;
}

/**
 * Reads a tar archive that contains nothing but files and directories. `select` says which files
 * to keep, before anything of them is read, and gets their content.
 */
export async function readTar(
  source: AsyncIterable<Buffer>,
  select: (file: TarEntry) => ((content: Buffer) => void) | undefined,
): Promise<TarSummary> {
  const input = createByteReader(source);
  const seen = new Set<string>();
  let extension: Extension = {};
  let entries = 0;

  for (let headers = 0; ; headers += 1) {
    const block = await input.take(BLOCK);
    if (isZero(block)) break;
    if (headers >= MAX_ARCHIVE_ENTRIES) throw tooLarge('the archive contains too many files');
    const { name, size, type } = parseHeader(block);
    if (size > MAX_UNPACKED_BYTES) throw tooLarge('the archive contains a file that is too large');
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;

    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > MAX_EXTENSION_BYTES) throw tooLarge('the archive has too many attributes');
      const data = await input.take(size);
      await input.skip(padding);
      const said = type === 'L' ? { name: text(data) } : parseAttributes(data);
      const isAboutNext = said.name !== undefined || said.size !== undefined;
      if (isAboutNext && (type === 'g' || isPending(extension))) {
        throw invalid('the archive has contradictory names or sizes');
      }
      extension = { ...extension, ...said };
      continue;
    }

    const isDirectory = type === '5';
    if (!isDirectory && type !== '0' && type !== '\0') {
      throw unsafe('the archive contains a link or a special file');
    }
    if (isDirectory && size > 0) throw invalid('the archive has a directory with content');
    // Some writers repeat the size. A different one would let two readers see different files.
    if (extension.size !== undefined && extension.size !== size) {
      throw invalid('the archive has contradictory names or sizes');
    }
    const segments = segmentsOf(extension.name ?? name, isDirectory);
    extension = {};
    entries += 1;
    if (isDirectory) continue;

    const path = segments.join('/');
    if (seen.has(path)) throw invalid('the archive contains the same file twice');
    seen.add(path);
    const keep = select({ segments, size });
    if (keep === undefined) await input.skip(size);
    else keep(await input.take(size));
    await input.skip(padding);
  }
  if (isPending(extension)) throw invalid('the archive ends too early');
  await input.finish();
  return { entries, bytes: input.total() };
}
