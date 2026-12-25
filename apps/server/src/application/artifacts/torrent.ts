import type { ContentHasher } from '../ports.js';
import { byteText, readBencode, type BencodeDictionary, type BencodeValue } from './bencode.js';
import { infoHashesOf, type InfoHashes } from './info-hashes.js';
import { invalid, unsupported } from './problem.js';

const SHA1_BYTES = 20;
const SHA256_BYTES = 32;
const MIN_V2_PIECE_BYTES = 16 * 1024;
const MAX_NAME_BYTES = 1024;

/** Path components that would leave the directory of the torrent, or that no file can have. */
const UNSAFE_COMPONENT = /^\.{0,2}$|[/\0]/;

/** Sizes of files by path. */
type Files = ReadonlyMap<string, number>;

function field<T extends BencodeValue['type']>(
  { entries }: BencodeDictionary,
  name: string,
  type: T,
): Extract<BencodeValue, { type: T }> | undefined {
  const value = entries.get(name);
  if (value === undefined) return undefined;
  if (value.type !== type) return invalid(`"${name}" is not a ${type}`);
  return value as Extract<BencodeValue, { type: T }>;
}

function sizeOf(dictionary: BencodeDictionary): number {
  const length = field(dictionary, 'length', 'integer')?.value;
  if (length === undefined || length < 0) return invalid('a file has no valid length');
  return length;
}

function component(bytes: Uint8Array): string {
  if (bytes.length > MAX_NAME_BYTES) return invalid('a name is too long');
  const text = byteText(bytes);
  if (UNSAFE_COMPONENT.test(text)) return invalid('a name is not a safe path component');
  return text;
}

/** Adds up sizes and stays exact. */
function plus(total: number, size: number): number {
  const sum = total + size;
  return Number.isSafeInteger(sum) ? sum : invalid('the files are too large');
}

function addFile(files: Map<string, number>, path: readonly string[], size: number): void {
  const key = path.join('/');
  if (files.has(key)) invalid('a file is listed twice');
  files.set(key, size);
}

function readV1(info: BencodeDictionary, name: string, pieceBytes: number): Files {
  const pieces = field(info, 'pieces', 'string')?.bytes ?? invalid('"pieces" is missing');
  const list = field(info, 'files', 'list');
  if (info.entries.has('length') === (list !== undefined)) {
    invalid('must have either "length" or "files"');
  }
  const files = new Map<string, number>();
  let total = 0;
  if (list === undefined) {
    total = sizeOf(info);
    addFile(files, [name], total);
  } else {
    if (list.items.length === 0) invalid('"files" is empty');
    for (const item of list.items) {
      if (item.type !== 'dictionary') return invalid('a file is not a dictionary');
      const size = sizeOf(item);
      total = plus(total, size);
      const path = (field(item, 'path', 'list')?.items ?? []).map((part) =>
        part.type === 'string' ? component(part.bytes) : invalid('a path is malformed'),
      );
      if (path.length === 0) invalid('a file has no path');
      // Padding only aligns the next file, and several paddings may have the same name.
      const attributes = field(item, 'attr', 'string')?.bytes ?? new Uint8Array();
      if (!byteText(attributes).includes('p')) addFile(files, [name, ...path], size);
    }
  }
  if (pieces.length !== Math.ceil(total / pieceBytes) * SHA1_BYTES) {
    invalid('the number of pieces does not match the size');
  }
  return files;
}

function readV2(info: BencodeDictionary, name: string, pieceBytes: number): Files {
  if (pieceBytes < MIN_V2_PIECE_BYTES || !Number.isInteger(Math.log2(pieceBytes))) {
    invalid('"piece length" is not valid for version 2');
  }
  const tree = field(info, 'file tree', 'dictionary') ?? invalid('"file tree" is missing');
  const files = new Map<string, number>();
  // The reader has bounded the depth of the tree.
  const walk = (directory: BencodeDictionary, path: readonly string[]): void => {
    if (directory.entries.size === 0) invalid('a directory is empty');
    for (const [key, node] of directory.entries) {
      if (node.type !== 'dictionary') return invalid('"file tree" is malformed');
      if (key !== '') {
        if (UNSAFE_COMPONENT.test(key)) invalid('a name is not a safe path component');
        walk(node, [...path, key]);
        continue;
      }
      // An entry without a name describes the file itself, which cannot be a directory too.
      if (path.length === 0 || directory.entries.size > 1) invalid('"file tree" is malformed');
      const size = sizeOf(node);
      const root = field(node, 'pieces root', 'string')?.bytes.length;
      if (root !== (size === 0 ? undefined : SHA256_BYTES)) invalid('"pieces root" is malformed');
      addFile(files, path, size);
    }
  };
  walk(tree, []);
  // Version 1 has no directory only if there is a single file with the name of the torrent.
  if (files.size === 1 && files.has(name)) return files;
  return new Map([...files].map(([path, size]) => [`${name}/${path}`, size]));
}

function sameFiles(one: Files, other: Files): boolean {
  return one.size === other.size && [...one].every(([path, size]) => other.get(path) === size);
}

/**
 * Checks torrent metadata and computes its info hashes from the original bytes of `info`. Supports
 * version 1, version 2 and hybrids of both. Reads no payload, follows no URL and writes no file.
 * Throws `ArtifactProblem`.
 */
export function inspectTorrent(bytes: Uint8Array, hasher: ContentHasher): InfoHashes {
  const root = readBencode(bytes);
  if (root.type !== 'dictionary') return invalid('is not a dictionary');
  const info = field(root, 'info', 'dictionary') ?? invalid('"info" is missing');
  const name = component((field(info, 'name', 'string') ?? invalid('"name" is missing')).bytes);
  const pieceBytes = field(info, 'piece length', 'integer')?.value ?? 0;
  if (pieceBytes <= 0) invalid('"piece length" is not valid');

  const version = field(info, 'meta version', 'integer')?.value;
  if (version !== undefined && version !== 2) return unsupported('unknown "meta version"');
  if (version === undefined && info.entries.has('file tree')) {
    invalid('"file tree" without "meta version"');
  }
  // Either of them can only be missing if the other one is not.
  const first =
    version === undefined || info.entries.has('pieces') ? readV1(info, name, pieceBytes) : null;
  const second = version === 2 ? readV2(info, name, pieceBytes) : null;
  if (first !== null && second !== null && !sameFiles(first, second)) {
    invalid('versions 1 and 2 describe different files');
  }
  const v1 = first === null ? null : hasher.sha1(info.source);
  const v2 = second === null ? null : hasher.sha256(info.source);
  return infoHashesOf(v1, v2) ?? invalid('has no version');
}
