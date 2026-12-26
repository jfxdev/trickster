// The source code that has to be offered next to an image, as one artifact in the same repository of the registry.
// See docs/adr/031-corresponding-source.md.
//
// The artifact consists of the files of the source packages themselves, not of archives around them. So its digest
// follows from the checksums that Debian has signed, before anything is downloaded: two images with the same packages
// have the same artifact, and whether it is there already is one question to the registry.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compare, indexSources, wantedSources, type SourceFile } from './debian.ts';
import type { Inventory } from './inventory.ts';

/** The tag of the artifact that belongs to a version of the image. */
export const sourceTag = (version: string) => `${version}-source`;

export interface DebianSource {
  readonly source: string;
  readonly version: string;
  readonly binaries: readonly string[];
  readonly builtInto: readonly string[];
  readonly files: readonly string[];
}

export interface NpmSource {
  readonly repository: string;
  readonly commit: string;
  readonly packages: readonly string[];
  readonly files: readonly string[];
}

export interface SourceList {
  readonly schemaVersion: 1;
  readonly debian: readonly DebianSource[];
  readonly npm: readonly NpmSource[];
  readonly files: readonly SourceFile[];
}

/** An entry of release/npm-sources.json: the commit that packages were built from, and its archive. */
export interface RecordedSource {
  readonly repository: string;
  readonly commit: string;
  readonly sha256: string;
  readonly size: number;
  readonly packages: readonly string[];
}

/** Licenses that do not ask for the source. For any other one it has to be recorded, or nothing is released. */
const WITHOUT_SOURCE = new Set([
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
]);

/** What `git archive` of GitHub makes of a commit. */
function archiveOf({ repository, commit, sha256, size }: RecordedSource): SourceFile {
  const [, path = ''] = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repository) ?? [];
  if (path === '' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Not a commit on GitHub: ${repository} ${commit}`);
  }
  return {
    name: `${path.replace('/', '-')}-${commit}.tar.gz`,
    sha256,
    size,
    url: `https://codeload.github.com/${path}/tar.gz/${commit}`,
  };
}

/** Finds the source of everything in the image that needs one. Whatever is missing is an error. */
export function listSources(
  inventory: Inventory,
  index: string,
  recorded: readonly RecordedSource[],
): SourceList {
  const files = new Map<string, SourceFile>();
  const add = (file: SourceFile): string => {
    const known = files.get(file.name);
    if (known !== undefined && known.sha256 !== file.sha256) {
      throw new Error(`Two different files are called ${file.name}`);
    }
    // Versions of a package can share a file, such as the original archive.
    if (known === undefined) files.set(file.name, file);
    return file.name;
  };

  const wanted = wantedSources(inventory.status);
  const available = indexSources(index);
  const problems = wanted
    .filter(({ source, version }) => !available.has(`${source} ${version}`))
    .map(({ source, version }) => `Debian's index has no source of ${source} ${version}`);
  const documented = new Set(inventory.copyrights);
  for (const binary of new Set(wanted.flatMap(({ binaries }) => binaries))) {
    const [name = ''] = binary.split(' ');
    if (!documented.has(name)) problems.push(`The image has no notices of ${name}`);
  }

  const covered = new Set(recorded.flatMap(({ packages }) => packages));
  const needed = inventory.npm
    .filter(({ license }) => !WITHOUT_SOURCE.has(license))
    .map(({ name, version, license }) => ({ id: `${name}@${version}`, license }));
  for (const { id, license } of needed) {
    if (!covered.has(id)) {
      problems.push(`release/npm-sources.json has no source of ${id} (${license})`);
    }
  }
  const present = new Set(needed.map(({ id }) => id));
  for (const id of covered) {
    if (!present.has(id)) problems.push(`release/npm-sources.json names ${id}, which is not there`);
  }
  if (problems.length > 0) throw new Error(problems.sort().join('. '));

  const debian = wanted.map((entry) => ({
    ...entry,
    files: (available.get(`${entry.source} ${entry.version}`) ?? []).map(add).sort(),
  }));
  const npm = recorded
    .map((entry) => ({
      repository: entry.repository,
      commit: entry.commit,
      packages: [...entry.packages].sort(),
      files: [add(archiveOf(entry))],
    }))
    .sort((a, b) => compare(a.repository, b.repository));
  return {
    schemaVersion: 1,
    debian,
    npm,
    files: [...files.values()].sort((a, b) => compare(a.name, b.name)),
  };
}

interface Sbom {
  readonly predicate?: {
    readonly packages?: readonly {
      readonly externalRefs?: readonly { readonly referenceLocator?: string }[];
    }[];
  };
}

/**
 * Compares the list with the SBOM of the image, which another program made. Both have to know the same Debian
 * packages, in the same versions and from the same source.
 */
export function checkAgainstSbom(sources: SourceList, sbom: unknown): void {
  const locators = ((sbom as Sbom).predicate?.packages ?? [])
    .flatMap(({ externalRefs = [] }) => externalRefs)
    .map(({ referenceLocator = '' }) =>
      /^pkg:deb\/debian\/([^@]+)@([^?]+)\?(.*)$/.exec(referenceLocator),
    )
    .filter((match) => match !== null);
  const inSbom = locators.map(([, name = '', version = '', query]) => {
    const qualifiers = new URLSearchParams(query);
    const own = decodeURIComponent(version);
    const [source = '', sourceVersion = own] = (
      qualifiers.get('upstream') ?? decodeURIComponent(name)
    ).split('@');
    const binary = `${decodeURIComponent(name)} ${own} ${qualifiers.get('arch') ?? ''}`;
    return `${binary} from ${source} ${sourceVersion}`;
  });
  const inList = sources.debian.flatMap(({ source, version, binaries }) =>
    binaries.map((binary) => `${binary} from ${source} ${version}`),
  );
  const [left, right] = [new Set(inSbom), new Set(inList)];
  const differences = [
    ...[...left].filter((entry) => !right.has(entry)).map((entry) => `only the SBOM has ${entry}`),
    ...[...right].filter((entry) => !left.has(entry)).map((entry) => `the SBOM lacks ${entry}`),
  ];
  if (differences.length > 0) {
    throw new Error(`The SBOM and the sources do not match: ${differences.sort().join(', ')}`);
  }
}

/** Where files may come from. Their digests decide, so this only keeps mistakes from looking like downloads. */
const ORIGINS = ['https://snapshot.debian.org/archive/', 'https://codeload.github.com/'];

/** Reads a list that another job has written. */
export function parseSourceList(text: string): SourceList {
  const list = JSON.parse(text) as SourceList;
  const names = new Set<string>();
  // Another version can look like anything.
  const { schemaVersion } = list as { schemaVersion?: unknown };
  if (schemaVersion !== 1 || list.files.length === 0) throw new Error('Not a list of sources');
  for (const { name, sha256, size, url } of list.files) {
    const isValid =
      // It becomes a file name on the computer of whoever downloads the artifact.
      /^[A-Za-z0-9][\w.+~%:-]*$/.test(name) &&
      /^[0-9a-f]{64}$/.test(sha256) &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      ORIGINS.some((origin) => url.startsWith(origin)) &&
      !names.has(name);
    if (!isValid) throw new Error(`Not a source file: ${JSON.stringify({ name, sha256, url })}`);
    names.add(name);
  }
  const used = [...list.debian, ...list.npm].flatMap((entry) => entry.files);
  if (used.some((name) => !names.has(name)) || names.size !== new Set(used).size) {
    throw new Error('The list of sources contradicts itself');
  }
  return list;
}

export const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const checksums = ({ files }: SourceList) =>
  files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join('');

const README = `Source code of the Trickstarr container image

These are the unmodified source packages of all Debian packages in the image, including those that were linked into
others, and the source of the npm packages under the MPL-2.0. SOURCES.json says which file belongs to which package and
version, and where it was published first.

  sha256sum --check SHA256SUMS
  dpkg-source --extract <package>.dsc

A source package of Debian contains the original source, Debian's changes, and in debian/rules the script that builds
and installs it. debian/copyright has the licenses.

How the image is put together from these packages is in the Dockerfile and in scripts/container-build.sh, in the tag of
https://github.com/jfxdev/trickstarr that has the name of the version. That code is under the MIT license.
`;

export const MEDIA_TYPE = 'application/vnd.trickstarr.sources.v1+json';
const digestOf = (content: string | Uint8Array) =>
  createHash('sha256').update(content).digest('hex');

export interface Artifact {
  readonly digest: string;
  readonly manifest: string;
  /** What is made here and not downloaded, by SHA-256. */
  readonly documents: ReadonlyMap<string, string>;
}

/** Describes the artifact. It depends on nothing but the list, so not on a version, a commit or the time. */
export function describeArtifact(sources: SourceList): Artifact {
  const list = serialize(sources);
  const documents = [
    { name: 'README.txt', type: 'text/plain', content: README },
    { name: 'SOURCES.json', type: 'application/json', content: list },
    { name: 'SHA256SUMS', type: 'text/plain', content: checksums(sources) },
  ];
  const layer = (name: string, sha256: string, size: number, mediaType: string) => ({
    mediaType,
    digest: `sha256:${sha256}`,
    size,
    annotations: { 'org.opencontainers.image.title': name },
  });
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: MEDIA_TYPE,
    // The list is the configuration as well, because that can be read without downloading everything.
    config: {
      mediaType: MEDIA_TYPE,
      digest: `sha256:${digestOf(list)}`,
      size: Buffer.byteLength(list),
    },
    layers: [
      ...documents.map(({ name, type, content }) =>
        layer(name, digestOf(content), Buffer.byteLength(content), type),
      ),
      ...sources.files.map(({ name, sha256, size }) =>
        layer(name, sha256, size, 'application/octet-stream'),
      ),
    ],
    annotations: {
      'org.opencontainers.image.title': 'Source code of the Trickstarr container image',
      'org.opencontainers.image.source': 'https://github.com/jfxdev/trickstarr',
      'org.opencontainers.image.documentation':
        'https://github.com/jfxdev/trickstarr/blob/main/docs/licensing.md',
    },
  });
  return {
    digest: `sha256:${digestOf(manifest)}`,
    manifest,
    documents: new Map(documents.map(({ content }) => [digestOf(content), content])),
  };
}

export type Download = (url: string) => Promise<AsyncIterable<Uint8Array>>;

/** A file of 700 MB takes seconds, but the archive can be slow. */
const DOWNLOAD_MS = 10 * 60 * 1000;
export const download: Download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error(`${url} answered ${String(response.status)}`);
  }
  return response.body;
};

async function isIntact(path: string, { sha256, size }: SourceFile): Promise<boolean> {
  if (!existsSync(path) || statSync(path).size !== size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest('hex') === sha256;
}

async function fetchFile(file: SourceFile, path: string, load: Download): Promise<void> {
  const partial = `${path}.partial`;
  const target = await open(partial, 'w');
  try {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of await load(file.url)) {
      size += chunk.byteLength;
      if (size > file.size) break;
      hash.update(chunk);
      await target.write(chunk);
    }
    if (size !== file.size || hash.digest('hex') !== file.sha256) {
      throw new Error(`${file.url} is not the file that was expected`);
    }
    renameSync(partial, path);
  } finally {
    await target.close();
    rmSync(partial, { force: true });
  }
}

const ATTEMPTS = 4;
const PARALLEL = 4;

/** Writes the artifact into `directory`, as an OCI layout. What is there already is not downloaded again. */
export async function assemble(
  sources: SourceList,
  { digest, manifest, documents }: Artifact,
  directory: string,
  tools: { readonly load: Download; readonly wait: (milliseconds: number) => Promise<void> },
): Promise<void> {
  const blobs = join(directory, 'blobs', 'sha256');
  mkdirSync(blobs, { recursive: true });
  const queue = [...sources.files].sort((a, b) => b.size - a.size);
  const work = async () => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      const path = join(blobs, file.sha256);
      if (await isIntact(path, file)) continue;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await fetchFile(file, path, tools.load);
          break;
        } catch (error) {
          if (attempt >= ATTEMPTS) {
            queue.length = 0;
            throw error;
          }
          await tools.wait(1000 * 4 ** attempt);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));

  for (const [sha256, content] of documents) await writeFile(join(blobs, sha256), content);
  await writeFile(join(blobs, digest.replace('sha256:', '')), manifest);
  await writeFile(join(directory, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
  await writeFile(
    join(directory, 'index.json'),
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          artifactType: MEDIA_TYPE,
          digest,
          size: Buffer.byteLength(manifest),
        },
      ],
    }),
  );
}
