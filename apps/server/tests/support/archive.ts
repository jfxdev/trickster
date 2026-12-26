// Writes tar archives by hand, because no ordinary tool produces most of what is refused.
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { ProviderManifestInput } from '@trickstarr/sdk';
import { pluginPackage } from './plugin-store.js';

export interface Entry {
  readonly name: string;
  readonly content?: string | Uint8Array;
  /** Type flag. A file unless given. */
  readonly type?: string;
  readonly link?: string;
  readonly prefix?: string;
  /** What the header says, if that is not the truth. */
  readonly size?: number | string;
  readonly magic?: string;
  readonly checksum?: number;
}

const BLOCK = 512;
const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, '0');

function entry({ name, content = '', type = '0', link = '', ...rest }: Entry): Buffer {
  const { prefix = '', size, magic = 'ustar\x0000', checksum } = rest;
  const body = Buffer.from(content as string);
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'latin1');
  header.write(octal(0o644, 8), 100);
  header.write(typeof size === 'string' ? size : octal(size ?? body.length, 12), 124, 'latin1');
  header.write(octal(0, 12), 136);
  header.write(' '.repeat(8), 148);
  header.write(type, 156);
  header.write(link, 157);
  header.write(magic, 257, 'latin1');
  header.write(prefix, 345);
  const sum = checksum ?? header.reduce((total, byte) => total + byte, 0);
  header.write(`${octal(sum, 7)}\0 `, 148, 'latin1');
  return Buffer.concat([header, body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK)]);
}

export const END = Buffer.alloc(2 * BLOCK);
export const tar = (entries: readonly Entry[], end: Uint8Array = END): Buffer =>
  Buffer.concat([...entries.map(entry), end]);
export const tgz = (entries: readonly Entry[], end?: Uint8Array): Buffer =>
  gzipSync(tar(entries, end));

/** Extended attributes for the entry that follows. */
export function attributes(values: Readonly<Record<string, string>>, type = 'x'): Entry {
  const records = Object.entries(values).map(([key, value]) => {
    const rest = Buffer.byteLength(` ${key}=${value}\n`);
    let length = rest;
    while (length !== rest + String(length).length) length = rest + String(length).length;
    return `${String(length)} ${key}=${value}\n`;
  });
  return { name: 'attributes', type, content: records.join('') };
}

export function pluginEntries(
  overrides: Partial<ProviderManifestInput> = {},
  extra = '',
  directory = 'package/',
): Entry[] {
  const { manifest, artifact } = pluginPackage(overrides, extra);
  return [
    { name: `${directory}manifest.json`, content: manifest },
    { name: `${directory}plugin.mjs`, content: artifact },
  ];
}

export const pluginArchive = (...options: Parameters<typeof pluginEntries>): Buffer =>
  tgz(pluginEntries(...options));

const digest = (algorithm: string, bytes: Uint8Array) => createHash(algorithm).update(bytes);
export const integrityOf = (bytes: Uint8Array): string =>
  `sha512-${digest('sha512', bytes).digest('base64')}`;
export const sha256Of = (bytes: Uint8Array): string => digest('sha256', bytes).digest('hex');
