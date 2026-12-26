// Which source packages belong to the Debian packages of an image. No input or output here.
// The formats are those of deb822(5), deb-control(5) and Debian Policy 5.6.24 and 7.8.

export type Paragraph = ReadonlyMap<string, string>;

/** The paragraphs of a control file. Lines of a folded field are joined by line breaks. */
export function parseControl(text: string): Paragraph[] {
  const paragraphs: Map<string, string>[] = [];
  let fields: Map<string, string> | undefined;
  let last = '';
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      fields = undefined;
      continue;
    }
    if (fields === undefined) {
      fields = new Map<string, string>();
      paragraphs.push(fields);
    }
    const [, name, value = ''] = /^([^\s:#-][^\s:]*):\s*(.*)$/.exec(line) ?? [];
    if (name !== undefined) {
      last = name.toLowerCase();
      fields.set(last, value.trimEnd());
    } else if (/^\s/.test(line) && fields.has(last)) {
      fields.set(last, `${fields.get(last) ?? ''}\n${line.trim()}`);
    } else {
      throw new Error(`Not a line of a control file: "${line.slice(0, 80)}"`);
    }
  }
  return paragraphs;
}

function field(paragraph: Paragraph, name: string): string {
  const value = paragraph.get(name);
  if (value === undefined || value === '') {
    throw new Error(`"${paragraph.get('package') ?? '?'}" has no field "${name}"`);
  }
  return value;
}

export interface WantedSource {
  readonly source: string;
  readonly version: string;
  /** Packages of the image that were built from it, as `name version architecture`. */
  readonly binaries: readonly string[];
  /** Packages of the image that contain compiled parts of it, without being built from it. */
  readonly builtInto: readonly string[];
}

/** The exact source packages behind the installed packages in the database of dpkg. */
export function wantedSources(status: string): WantedSource[] {
  const found = new Map<string, { binaries: Set<string>; builtInto: Set<string> }>();
  const entry = (source: string, version: string) => {
    const key = `${source} ${version}`;
    const known = found.get(key) ?? { binaries: new Set(), builtInto: new Set() };
    found.set(key, known);
    return known;
  };
  for (const paragraph of parseControl(status)) {
    const state = field(paragraph, 'status').split(' ')[2];
    if (state === 'not-installed' || state === 'config-files') continue;
    const name = field(paragraph, 'package');
    if (state !== 'installed') throw new Error(`The package "${name}" is ${String(state)}`);
    const version = field(paragraph, 'version');
    const binary = `${name} ${version} ${field(paragraph, 'architecture')}`;
    // The version of the source is only named where it differs, as in a rebuild: 0.19.0-3+b8 is from 0.19.0-3.
    const origin = paragraph.get('source') ?? name;
    const [, source, sourceVersion = version] = /^(\S+)(?: \((\S+)\))?$/.exec(origin) ?? [];
    if (source === undefined) throw new Error(`"${name}" has a strange source: "${origin}"`);
    entry(source, sourceVersion).binaries.add(binary);
    // What was linked into it statically. Its source is needed as well, in exactly that version.
    for (const list of ['built-using', 'static-built-using']) {
      const parts = (paragraph.get(list) ?? '').split(/,\s*/).filter((part) => part !== '');
      for (const part of parts) {
        const [, used, usedVersion] = /^(\S+) \(= (\S+)\)$/.exec(part.trim()) ?? [];
        if (used === undefined || usedVersion === undefined) {
          throw new Error(`"${name}" uses something without a version: "${part}"`);
        }
        entry(used, usedVersion).builtInto.add(binary);
      }
    }
  }
  if (found.size === 0) throw new Error('The image has no Debian packages');
  return [...found]
    .map(([key, { binaries, builtInto }]) => {
      const [source = '', version = ''] = key.split(' ');
      return { source, version, binaries: [...binaries].sort(), builtInto: [...builtInto].sort() };
    })
    .sort((a, b) => compare(`${a.source} ${a.version}`, `${b.source} ${b.version}`));
}

/** By code unit, so that the order does not depend on the language of a computer. */
export function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface SourceFile {
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
  readonly url: string;
}

/** Starts the entries of an archive in what scripts/release/image.ts reads. Not a field of Debian. */
export const REPOSITORY = 'trickstarr-repository';

/**
 * The files of every source package in the signed indexes, by `source version`. The digests come from Debian, so
 * a file that has the right one is the one that Debian released.
 */
export function indexSources(index: string): ReadonlyMap<string, readonly SourceFile[]> {
  const found = new Map<string, readonly SourceFile[]>();
  let repository: string | undefined;
  for (const paragraph of parseControl(index)) {
    const start = paragraph.get(REPOSITORY);
    if (start !== undefined) {
      repository = start.replace(/\/*$/, '');
      continue;
    }
    if (repository === undefined) throw new Error('An index does not say where it is from');
    const base = `${repository}/${field(paragraph, 'directory')}`;
    const lines = field(paragraph, 'checksums-sha256').split('\n');
    const files = lines
      .filter((line) => line !== '')
      .map((line) => {
        const [sha256 = '', size = '', name = '', ...rest] = line.split(/\s+/);
        if (!/^[0-9a-f]{64}$/.test(sha256) || !/^\d+$/.test(size) || !name || rest.length > 0) {
          throw new Error(`Not a checksum: "${line}"`);
        }
        return { name, sha256, size: Number(size), url: `${base}/${encodeURIComponent(name)}` };
      });
    const key = `${field(paragraph, 'package')} ${field(paragraph, 'version')}`;
    const known = found.get(key);
    if (known !== undefined && contentOf(known) !== contentOf(files)) {
      throw new Error(`Debian has two different sources of ${key}`);
    }
    if (known === undefined) found.set(key, files);
  }
  return found;
}

const contentOf = (files: readonly SourceFile[]) =>
  files
    .map(({ name, sha256 }) => `${name} ${sha256}`)
    .sort()
    .join('\n');
