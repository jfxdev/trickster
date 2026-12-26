import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { PluginAcquisitionError } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archiveReader } from '../../src/infrastructure/plugin-sources/archive-reader.js';
import { attributes, END, pluginEntries, tar, tgz, type Entry } from '../support/archive.js';
import { pluginPackage } from '../support/plugin-store.js';

const MIB = 1024 * 1024;
const signal = new AbortController().signal;
const read = (archive: Uint8Array) => archiveReader.read(archive, signal);

async function refusal(archive: Uint8Array): Promise<PluginAcquisitionError> {
  const error: unknown = await read(archive).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PluginAcquisitionError)) throw new Error(`unexpected: ${String(error)}`);
  return error;
}

const { manifest, artifact } = pluginPackage();
const plugin = pluginEntries();
const [manifestEntry, artifactEntry] = plugin as [Entry, Entry];

describe('reading an archive', () => {
  it.each([
    ['at the top', ''],
    ['below "./"', './'],
    ['in the directory of npm', 'package/'],
    ['in another directory', './my-plugin-1.0.0/'],
  ])('finds the plugin %s, byte for byte', async (_name, directory) => {
    const archive = tar(pluginEntries({}, '', directory));
    await expect(read(gzipSync(archive))).resolves.toEqual({
      files: { manifest, artifact },
      entries: 2,
      unpackedBytes: archive.length,
    });
  });

  it('passes over everything else', async () => {
    const { files, entries } = await read(
      tgz([
        attributes({ comment: 'a commit' }, 'g'),
        { name: './', type: '5' },
        { name: 'package/', type: '5' },
        { name: 'package/package.json', content: '{"scripts":{"install":"exit 1"}}' },
        manifestEntry,
        { name: 'package/dist/plugin.mjs', content: 'another file of the same name' },
        artifactEntry,
        { name: 'package/empty', type: '\0' },
      ]),
    );
    expect(files).toEqual({ manifest, artifact });
    expect(entries).toBe(7);
  });

  it('understands every way to write a long name', async () => {
    const long = `package/${'d/'.repeat(60)}file`;
    const { files } = await read(
      tgz([
        attributes({ path: 'package/manifest.json', size: String(manifest.length), mtime: '1.5' }),
        { name: 'shortened', content: manifest },
        { name: '././@LongLink', type: 'L', content: `${long}\0` },
        { name: 'shortened', content: 'x', magic: 'ustar  \0' },
        { name: 'plugin.mjs', prefix: 'package', content: artifact },
      ]),
    );
    expect(files).toEqual({ manifest, artifact });
  });

  it.each<[string, readonly Entry[], string]>([
    ['a parent directory', [{ name: 'package/../../escape' }], 'ARCHIVE_UNSAFE'],
    ['a parent in the prefix', [{ name: 'escape', prefix: '..' }], 'ARCHIVE_UNSAFE'],
    ['a parent in attributes', [attributes({ path: '../x' }), { name: 'x' }], 'ARCHIVE_UNSAFE'],
    [
      'a parent in a long name',
      [{ name: 'long', type: 'L', content: '../x\0' }, { name: 'x' }],
      'ARCHIVE_UNSAFE',
    ],
    ['a directory that is a parent', [{ name: '../', type: '5' }], 'ARCHIVE_UNSAFE'],
    ['an absolute name', [{ name: '/etc/passwd' }], 'ARCHIVE_UNSAFE'],
    ['a drive', [{ name: 'C:/x' }], 'ARCHIVE_UNSAFE'],
    ['a backslash', [{ name: '..\\x' }], 'ARCHIVE_UNSAFE'],
    ['a line break in a name', [{ name: 'a\nb' }], 'ARCHIVE_UNSAFE'],
    ['a zero byte in a name', [attributes({ path: 'a\0b' }), { name: 'x' }], 'ARCHIVE_UNSAFE'],
    ['an empty part of a name', [{ name: 'a//b' }], 'ARCHIVE_UNSAFE'],
    ['a file without a name', [{ name: '' }], 'ARCHIVE_UNSAFE'],
    ['a name that is not UTF-8', [{ name: 'a\xff' }], 'ARCHIVE_UNSAFE'],
    ['an endless name', [attributes({ path: 'a'.repeat(513) }), { name: 'x' }], 'ARCHIVE_UNSAFE'],
    [
      'a symbolic link',
      [{ name: 'package/plugin.mjs', type: '2', link: '/etc/passwd' }],
      'ARCHIVE_UNSAFE',
    ],
    ['a hard link', [{ name: 'x', type: '1', link: 'package/plugin.mjs' }], 'ARCHIVE_UNSAFE'],
    ['a link in attributes', [attributes({ linkpath: '/x' }), { name: 'x' }], 'ARCHIVE_UNSAFE'],
    ['a long link name', [{ name: 'x', type: 'K', content: '/etc/passwd' }], 'ARCHIVE_UNSAFE'],
    ['a device', [{ name: 'x', type: '3' }], 'ARCHIVE_UNSAFE'],
    ['a pipe', [{ name: 'x', type: '6' }], 'ARCHIVE_UNSAFE'],
    ['a sparse file', [attributes({ 'GNU.sparse.name': 'x' }), { name: 'x' }], 'ARCHIVE_UNSAFE'],
    ['the same file twice', [{ name: 'a' }, { name: './a' }], 'ARCHIVE_INVALID'],
    ...['0x2', '2.0', '2e0', '', ' 2'].map((size): [string, readonly Entry[], string] => [
      `a size written as "${size}"`,
      [attributes({ size }), { name: 'x', content: 'xx' }],
      'ARCHIVE_INVALID',
    ]),
    ['two sizes', [attributes({ size: '1' }), { name: 'x', content: 'xx' }], 'ARCHIVE_INVALID'],
    [
      'two long names',
      [attributes({ path: 'a' }), attributes({ path: 'b' }), { name: 'x' }],
      'ARCHIVE_INVALID',
    ],
    ['one name for all files', [attributes({ path: 'a' }, 'g'), { name: 'x' }], 'ARCHIVE_INVALID'],
    ['a name for nothing', [attributes({ path: 'a' })], 'ARCHIVE_INVALID'],
    ['attributes without a length', [{ name: 'x', type: 'x', content: 'a=b' }], 'ARCHIVE_INVALID'],
    ['attributes cut short', [{ name: 'x', type: 'x', content: '99 a=b\n' }], 'ARCHIVE_INVALID'],
    [
      'an attribute twice',
      [{ name: 'x', type: 'x', content: '7 a=bc\n7 a=de\n' }],
      'ARCHIVE_INVALID',
    ],
    ['a directory with content', [{ name: 'd', type: '5', content: 'x' }], 'ARCHIVE_INVALID'],
    ['a damaged header', [{ name: 'x', checksum: 1 }], 'ARCHIVE_INVALID'],
    ['a negative size', [{ name: 'x', size: '-0000000001' }], 'ARCHIVE_INVALID'],
    ['a binary size', [{ name: 'x', size: '\x80\0\0\0\0\0\0\0\0\0\x02\0' }], 'ARCHIVE_INVALID'],
    ['a header of the original tar', [{ name: 'x', magic: '\0'.repeat(8) }], 'ARCHIVE_INVALID'],
    ['a huge file', [{ name: 'x', size: 64 * MIB + 1 }], 'TOO_LARGE'],
    [
      'too many attributes',
      [{ name: 'x', type: 'x', content: Buffer.alloc(64 * 1024 + 1) }],
      'TOO_LARGE',
    ],
    [
      'too many files',
      Array.from({ length: 999 }, (_, index) => ({ name: `f${String(index)}` })),
      'TOO_LARGE',
    ],
    ['an oversized manifest', [{ name: 'manifest.json', size: 128 * 1024 + 1 }], 'TOO_LARGE'],
  ])('refuses %s', async (name, entries, reason) => {
    // The plugin itself is complete, so nothing but the entry in question can be the cause.
    const all = name === 'an oversized manifest' ? entries : [...plugin, ...entries];
    const error = await refusal(tgz(all));
    expect(error.reason).toBe(reason);
    expect(error.message).not.toMatch(/passwd|escape/);
  });

  it.each<[string, readonly Entry[]]>([
    ['has no artifact', [manifestEntry]],
    ['has no manifest', [artifactEntry]],
    ['has neither', [{ name: 'README.md' }]],
    ['is empty', []],
    ['keeps them apart', [manifestEntry, { ...artifactEntry, name: 'plugin.mjs' }]],
    ['has two plugins', [...plugin, ...pluginEntries({}, '', '')]],
    [
      'puts a byte order mark before a name',
      [
        { ...manifestEntry, name: '\xef\xbb\xbfmanifest.json' },
        { ...artifactEntry, name: 'plugin.mjs' },
      ],
    ],
    ['hides them deeper', pluginEntries({}, '', 'package/dist/')],
  ])('refuses one that %s', async (_name, entries) => {
    await expect(refusal(tgz(entries))).resolves.toMatchObject({ reason: 'LAYOUT_INVALID' });
  });

  it.each<[string, Uint8Array]>([
    ['nothing', Buffer.alloc(0)],
    ['something other than gzip', Buffer.from('PK\x03\x04')],
    ['a plain tar file', tar(plugin)],
    ['compressed text', gzipSync('not a tar file'.repeat(100))],
    ['half an archive', tgz(plugin).subarray(0, 200)],
    ['an archive without an end', tgz(plugin, Buffer.alloc(0))],
    ['a file that is cut off', gzipSync(tar(plugin).subarray(0, 700))],
    ['more after the end', tgz(plugin, Buffer.concat([END, Buffer.from('x')]))],
    ['a second archive after the end', tgz(plugin, Buffer.concat([END, tar(plugin)]))],
    ['a damaged checksum', damaged(tgz(plugin))],
  ])('refuses %s', async (_name, archive) => {
    await expect(refusal(archive)).resolves.toMatchObject({ reason: 'ARCHIVE_INVALID' });
  });

  it('stops expanding at the limit, wherever the bytes are', async () => {
    const bomb = gzipSync(Buffer.alloc(80 * MIB));
    expect(bomb.length).toBeLessThan(MIB);
    // Nothing but zeros is the end of an archive, and that has a limit too.
    await expect(refusal(bomb)).resolves.toMatchObject({ reason: 'TOO_LARGE' });
    const filler = (name: string): Entry => ({ name, content: Buffer.alloc(33 * MIB) });
    await expect(refusal(tgz([...plugin, filler('a'), filler('b')]))).resolves.toMatchObject({
      reason: 'TOO_LARGE',
    });
  });

  it('can be cancelled', async () => {
    const controller = new AbortController();
    const reading = archiveReader.read(gzipSync(Buffer.alloc(60 * MIB)), controller.signal);
    setImmediate(() => {
      controller.abort();
    });
    await expect(reading).rejects.toMatchObject({ reason: 'CANCELLED' });
  });
});

function damaged(archive: Buffer): Buffer {
  const copy = Buffer.from(archive);
  copy.writeUInt32LE(0, copy.length - 8);
  return copy;
}

describe('archives of ordinary tools', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'trickstarr-archive-'));
    const root = join(directory, 'plugin');
    const deep = join(root, 'docs', 'a-long-name-'.repeat(7), 'another-long-name-'.repeat(4));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'file-with-ünicode.md'), 'x');
    writeFileSync(join(root, 'manifest.json'), manifest);
    writeFileSync(join(root, 'plugin.mjs'), artifact);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'example', version: '1.0.0', files: ['*.json', '*.mjs', 'docs'] }),
    );
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(['gnu', 'posix', 'ustar'])('are read: tar, format %s', async (format) => {
    const file = join(directory, 'plugin.tgz');
    execFileSync('tar', [`--format=${format}`, '-czf', file, '-C', join(directory, 'plugin'), '.']);
    await expect(read(readFileSync(file))).resolves.toMatchObject({
      files: { manifest, artifact },
    });
  });

  it('are read: npm pack', async () => {
    execFileSync('npm', ['pack', '--ignore-scripts', '--offline', join(directory, 'plugin')], {
      cwd: directory,
      stdio: 'pipe',
    });
    const { files, entries } = await read(readFileSync(join(directory, 'example-1.0.0.tgz')));
    expect(files).toEqual({ manifest, artifact });
    expect(entries).toBe(4);
  });
});
