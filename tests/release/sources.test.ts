import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, type Context } from '../../scripts/release/commands.ts';
import { indexSources, parseControl, wantedSources } from '../../scripts/release/debian.ts';
import { createImageTools } from '../../scripts/release/image.ts';
import { readInventory, type Inventory } from '../../scripts/release/inventory.ts';
import {
  assemble,
  checkAgainstSbom,
  checksums,
  describeArtifact,
  download,
  listSources,
  parseSourceList,
  serialize,
  type RecordedSource,
} from '../../scripts/release/sources.ts';

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');

const installed = (name: string, version: string, more = '') =>
  `Package: ${name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${version}\n${more}`;
const STATUS = [
  // Rebuilt without a change to its source, and linked statically with an older C library.
  installed('tini', '0.19.0-3+b8', 'Source: tini (0.19.0-3)\nBuilt-Using: glibc (= 2.41-12)\n'),
  installed('libc6', '2.41-13', 'Source: glibc\nDescription: C library\n More of it.\n .\n'),
  installed('libc-bin', '2.41-13', 'Source: glibc\n'),
  installed('sqv', '1.0', 'Static-Built-Using: rust-a (= 1.0-1), rust-b (= 2.0-1)\n'),
  'Package: gone\nStatus: deinstall ok config-files\nArchitecture: amd64\nVersion: 1\n',
].join('\n');

const entry = (source: string, version: string, files: Record<string, string>) =>
  [
    `Package: ${source}`,
    `Version: ${version}`,
    `Directory: pool/main/${source.slice(0, 1)}/${source}`,
    'Checksums-Sha256:',
    ...Object.entries(files).map(
      ([name, content]) => ` ${sha256(content)} ${String(content.length)} ${name}`,
    ),
    '',
  ].join('\n');
const ORIGIN = 'https://snapshot.debian.org/archive/debian/20261226T000000Z';
const FROM = `Trickstarr-Repository: ${ORIGIN}/\n`;
const FILES: Record<string, string> = {
  'tini_0.19.0-3.dsc': 'tini',
  'glibc_2.41-12.dsc': 'old C library',
  'glibc_2.41-13.dsc': 'C library',
  'glibc_2.41.orig.tar.xz': 'the same original for both',
  'sqv_1.0.dsc': 'sqv',
  'rust-a_1.0-1.dsc': 'a',
  'rust-b_2.0-1.dsc': 'b',
};
const pick = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, FILES[name] ?? '']));
const ENTRIES = [
  entry('tini', '0.19.0-3', pick('tini_0.19.0-3.dsc')),
  entry('glibc', '2.41-12', pick('glibc_2.41-12.dsc', 'glibc_2.41.orig.tar.xz')),
  entry('glibc', '2.41-13', pick('glibc_2.41-13.dsc', 'glibc_2.41.orig.tar.xz')),
  entry('sqv', '1.0', pick('sqv_1.0.dsc')),
  entry('rust-a', '1.0-1', pick('rust-a_1.0-1.dsc')),
  entry('rust-b', '2.0-1', pick('rust-b_2.0-1.dsc')),
  entry('unrelated', '1', { 'unrelated_1.dsc': 'x' }),
];
const INDEX = [FROM, ...ENTRIES].join('\n');

const COMMIT = 'a'.repeat(40);
const RECORDED: readonly RecordedSource[] = [
  {
    repository: 'https://github.com/o/filter',
    commit: COMMIT,
    sha256: sha256('archive'),
    size: 7,
    packages: ['@o/filter@1.0.0'],
  },
];
const INVENTORY: Inventory = {
  status: STATUS,
  copyrights: ['tini', 'libc6', 'libc-bin', 'sqv', 'gone'],
  npm: [
    { name: '@o/filter', version: '1.0.0', license: 'MPL-2.0' },
    { name: 'fast', version: '3.0.0', license: 'MIT' },
  ],
};
const LIST = listSources(INVENTORY, INDEX, RECORDED);

const purl = (name: string, version: string, upstream?: string) => ({
  externalRefs: [
    { referenceLocator: 'cpe:2.3:a:x' },
    {
      referenceLocator: `pkg:deb/debian/${name}@${encodeURIComponent(version)}?arch=amd64&distro=debian-13${
        upstream === undefined ? '' : `&upstream=${encodeURIComponent(upstream)}`
      }`,
    },
  ],
});
const SBOM = {
  predicate: {
    packages: [
      purl('tini', '0.19.0-3+b8', 'tini@0.19.0-3'),
      purl('libc6', '2.41-13', 'glibc'),
      purl('libc-bin', '2.41-13', 'glibc'),
      purl('sqv', '1.0'),
      { externalRefs: [{ referenceLocator: 'pkg:npm/fast@3.0.0' }] },
      {},
    ],
  },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'trickstarr-sources-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the sources of Debian packages', () => {
  it('are those of the exact versions, also of what was linked in', () => {
    expect(wantedSources(STATUS)).toEqual([
      {
        source: 'glibc',
        version: '2.41-12',
        binaries: [],
        builtInto: ['tini 0.19.0-3+b8 amd64'],
      },
      {
        source: 'glibc',
        version: '2.41-13',
        binaries: ['libc-bin 2.41-13 amd64', 'libc6 2.41-13 amd64'],
        builtInto: [],
      },
      { source: 'rust-a', version: '1.0-1', binaries: [], builtInto: ['sqv 1.0 amd64'] },
      { source: 'rust-b', version: '2.0-1', binaries: [], builtInto: ['sqv 1.0 amd64'] },
      { source: 'sqv', version: '1.0', binaries: ['sqv 1.0 amd64'], builtInto: [] },
      {
        source: 'tini',
        version: '0.19.0-3',
        binaries: ['tini 0.19.0-3+b8 amd64'],
        builtInto: [],
      },
    ]);
  });

  it('are not guessed if the database of dpkg is not clear', () => {
    expect(() => wantedSources('')).toThrow('no Debian packages');
    expect(() => wantedSources(installed('a', '1').replace('installed', 'unpacked'))).toThrow(
      'is unpacked',
    );
    expect(() => wantedSources(installed('a', '1', 'Built-Using: b (>= 1)\n'))).toThrow(
      'without a version',
    );
    expect(() => wantedSources(installed('a', '1', 'Source: a b c\n'))).toThrow('strange source');
    expect(() => wantedSources('Status: install ok installed\n')).toThrow('no field "package"');
    expect(() => parseControl('no field\n')).toThrow('Not a line');
    expect(() => parseControl(' continued\n')).toThrow('Not a line');
  });

  it('come with the checksums that Debian has signed, and with their address', () => {
    expect(indexSources(INDEX).get('glibc 2.41-12')?.[0]).toEqual({
      name: 'glibc_2.41-12.dsc',
      sha256: sha256('old C library'),
      size: 13,
      url: `${ORIGIN}/pool/main/g/glibc/glibc_2.41-12.dsc`,
    });
    const tini = entry('tini', '0.19.0-3', { 'tini_0.19.0-3.dsc': 'another' });
    // The same package can be in two archives, but only with the same files.
    expect(indexSources([INDEX, ENTRIES[0]].join('\n')).size).toBe(7);
    expect(() => indexSources([INDEX, tini].join('\n'))).toThrow('two different sources of tini');
    expect(() => indexSources(tini)).toThrow('where it is from');
    expect(() => indexSources(`${FROM}\n${tini.replace(/ \d+ tini/, ' tini')}`)).toThrow(
      'Not a checksum',
    );
  });
});

describe('the list of sources', () => {
  it('has every file once, and says what it belongs to', () => {
    expect(LIST.files.map(({ name }) => name)).toEqual(
      [...Object.keys(FILES), `o-filter-${COMMIT}.tar.gz`].sort(),
    );
    expect(LIST.debian.find(({ version }) => version === '2.41-12')?.files).toEqual([
      'glibc_2.41-12.dsc',
      'glibc_2.41.orig.tar.xz',
    ]);
    expect(LIST.npm).toEqual([
      {
        repository: 'https://github.com/o/filter',
        commit: COMMIT,
        packages: ['@o/filter@1.0.0'],
        files: [`o-filter-${COMMIT}.tar.gz`],
      },
    ]);
    expect(LIST.files.at(-1)?.url).toBeDefined();
    expect(checksums(LIST)).toContain(`${sha256('tini')}  tini_0.19.0-3.dsc\n`);
    expect(parseSourceList(serialize(LIST))).toEqual(LIST);
  });

  it('is refused if anything is missing, and names all of it', () => {
    const [recorded] = RECORDED;
    const attempt = (changes: Partial<Inventory>, index = INDEX, records = RECORDED) =>
      listSources({ ...INVENTORY, ...changes }, index, records);
    const without = [FROM, ...ENTRIES.slice(2)].join('\n');
    expect(() => attempt({}, without)).toThrow(/of glibc 2\.41-12\. .+ of tini 0\.19\.0-3/);
    expect(() => attempt({ copyrights: ['tini', 'libc6', 'sqv'] })).toThrow(
      'no notices of libc-bin',
    );
    expect(() => attempt({}, INDEX, [])).toThrow('no source of @o/filter@1.0.0 (MPL-2.0)');
    // An update of a package must not keep the source of the former version.
    const npm = [{ name: '@o/filter', version: '1.0.1', license: 'MPL-2.0' }];
    expect(() => attempt({ npm })).toThrow(
      /no source of @o\/filter@1\.0\.1.*names @o\/filter@1\.0\.0, which is not there/,
    );
    // What nobody has looked at counts as asking for it.
    const unknown = [...INVENTORY.npm, { name: 'x', version: '1.0.0', license: 'none' }];
    expect(() => attempt({ npm: unknown })).toThrow('no source of x@1.0.0 (none)');
    if (recorded === undefined) throw new Error('No record');
    for (const changes of [{ commit: 'main' }, { repository: 'https://example.org/o/filter' }]) {
      expect(() => attempt({}, INDEX, [{ ...recorded, ...changes }])).toThrow('Not a commit');
    }
    const clash = INDEX.replace(sha256('a'), sha256('b')).replace(
      'rust-a_1.0-1.dsc',
      'sqv_1.0.dsc',
    );
    expect(() => attempt({}, clash)).toThrow('Two different files are called sqv_1.0.dsc');
  });

  it('has to agree with the SBOM of the image', () => {
    expect(() => {
      checkAgainstSbom(LIST, SBOM);
    }).not.toThrow();
    const [first, ...others] = SBOM.predicate.packages;
    const check = (packages: unknown[]) => () => {
      checkAgainstSbom(LIST, { predicate: { packages } });
    };
    expect(check(others)).toThrow('the SBOM lacks tini 0.19.0-3+b8 amd64 from tini 0.19.0-3');
    expect(check([first, ...others, purl('new', '1')])).toThrow('only the SBOM has new 1 amd64');
    expect(check([purl('tini', '0.19.0-3+b8', 'tini@0.19.0-2'), ...others])).toThrow(
      'do not match',
    );
    expect(() => {
      checkAgainstSbom(LIST, {});
    }).toThrow('do not match');
  });

  it('from another job is checked before it is used', () => {
    const [file, ...files] = LIST.files;
    if (file === undefined) throw new Error('No file');
    const attempt = (changes: object) => () =>
      parseSourceList(JSON.stringify({ ...LIST, ...changes }));
    expect(attempt({ schemaVersion: 2 })).toThrow('Not a list');
    expect(attempt({ files: [] })).toThrow('Not a list');
    for (const changes of [
      { name: '../../etc/passwd' },
      { name: '.profile' },
      { sha256: 'abc' },
      { size: 0 },
      { url: 'http://snapshot.debian.org/archive/x' },
      { url: 'https://snapshot.debian.org.example.org/archive/x' },
    ]) {
      expect(attempt({ files: [{ ...file, ...changes }, ...files] })).toThrow('Not a source file');
    }
    expect(attempt({ files: [file, file, ...files] })).toThrow('Not a source file');
    expect(attempt({ files })).toThrow('contradicts itself');
    expect(attempt({ npm: [] })).toThrow('contradicts itself');
  });
});

describe('the artifact', () => {
  const artifact = describeArtifact(LIST);
  const contents = new Map([
    ...Object.values(FILES).map((content) => [sha256(content), content] as const),
    [sha256('archive'), 'archive'] as const,
  ]);
  const byUrl = new Map(LIST.files.map((file) => [file.url, contents.get(file.sha256) ?? '']));
  const stream = async function* (text: string) {
    yield await Promise.resolve(Buffer.from(text.slice(0, 3)));
    yield Buffer.from(text.slice(3));
  };
  const loader = (answer: (url: string, count: number) => string) => {
    const loaded: string[] = [];
    return {
      loaded,
      load: (url: string) => {
        loaded.push(url);
        try {
          return Promise.resolve(stream(answer(url, loaded.length)));
        } catch (error) {
          return Promise.reject(error as Error);
        }
      },
    };
  };
  const good = (url: string) => byUrl.get(url) ?? '';
  const waits: number[] = [];
  const wait = (milliseconds: number) => {
    waits.push(milliseconds);
    return Promise.resolve();
  };
  const blobs = () => join(root, 'blobs/sha256');

  it('depends on nothing but the packages', () => {
    expect(describeArtifact(listSources(INVENTORY, INDEX, RECORDED)).digest).toBe(artifact.digest);
    const reordered = [FROM, ...ENTRIES.toReversed()].join('\n');
    expect(describeArtifact(listSources(INVENTORY, reordered, RECORDED)).digest).toBe(
      artifact.digest,
    );
    const manifest = JSON.parse(artifact.manifest) as {
      config: { digest: string };
      layers: { digest: string; size: number; annotations: Record<string, string> }[];
    };
    expect(manifest.config.digest).toBe(`sha256:${sha256(serialize(LIST))}`);
    // The files themselves, so the digests are those that Debian has signed.
    expect(manifest.layers).toHaveLength(LIST.files.length + 3);
    expect(manifest.layers).toContainEqual({
      mediaType: 'application/octet-stream',
      digest: `sha256:${sha256('tini')}`,
      size: 4,
      annotations: { 'org.opencontainers.image.title': 'tini_0.19.0-3.dsc' },
    });
  });

  it('is a complete layout, in which every file has its digest as its name', async () => {
    await assemble(LIST, artifact, root, { ...loader(good), wait });
    const names = readdirSync(blobs());
    expect(names).toHaveLength(LIST.files.length + 4);
    for (const name of names) {
      expect(sha256(readFileSync(join(blobs(), name), 'utf8'))).toBe(name);
    }
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      manifests: { digest: string; size: number }[];
    };
    expect(index.manifests).toMatchObject([
      { digest: artifact.digest, size: Buffer.byteLength(artifact.manifest) },
    ]);
  });

  it('is tried again after a failure, and keeps what is there and intact', async () => {
    const flaky = loader((url, count) => {
      if (count === 1) throw new Error('Connection lost');
      // Cut off, and something else of the same length.
      if (count === 2) return good(url).slice(0, -1);
      if (count === 3) return `${good(url).slice(0, -1)}?`;
      return good(url);
    });
    await assemble(LIST, artifact, root, { ...flaky, wait });
    expect(flaky.loaded).toHaveLength(LIST.files.length + 3);
    expect(waits).toContain(4000);

    const damaged = join(blobs(), sha256('sqv'));
    writeFileSync(damaged, 'sqx');
    writeFileSync(join(blobs(), sha256('tini')), 'cut');
    const second = loader(good);
    await assemble(LIST, artifact, root, { ...second, wait });
    expect(second.loaded.map((url) => url.split('/').at(-1)).sort()).toEqual([
      'sqv_1.0.dsc',
      'tini_0.19.0-3.dsc',
    ]);
    expect(readFileSync(damaged, 'utf8')).toBe('sqv');
  });

  it('is not made from a file that is wrong each time, and nothing of that stays', async () => {
    const { load, loaded } = loader((url) => (url.includes('sqv') ? 'far too long' : good(url)));
    await expect(assemble(LIST, artifact, root, { load, wait })).rejects.toThrow(
      'sqv_1.0.dsc is not the file that was expected',
    );
    expect(loaded.filter((url) => url.includes('sqv'))).toHaveLength(4);
    expect(existsSync(join(root, 'index.json'))).toBe(false);
    expect(existsSync(join(blobs(), sha256('sqv')))).toBe(false);
  });

  it('is downloaded as a stream, and only from an answer that is one', async () => {
    const server = createServer((request, response) => {
      response.statusCode = request.url === '/file' ? 200 : 404;
      response.end('content');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of await download(`${base}/file`)) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe('content');
      await expect(download(`${base}/other`)).rejects.toThrow('answered 404');
    } finally {
      server.close();
    }
  });
});

describe('an image', () => {
  const write = (path: string, content: unknown) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  };

  it('is read from the inside', () => {
    const store = 'app/node_modules/.pnpm/@o+filter@1.0.0/node_modules/@o/filter';
    write('var/lib/dpkg/status', STATUS);
    write('usr/share/doc/tini/copyright', 'MIT');
    write('usr/share/doc/libc6/changelog', '');
    write(`${store}/package.json`, INVENTORY.npm[0]);
    write(`${store}/dist/package.json`, { type: 'module' });
    write(`${store}/benchmarks/package.json`, { name: 'benchmarks', version: '1.0.0' });
    write('app/node_modules/old/package.json', {
      name: 'old',
      version: '1.0.0',
      licenses: [{ type: 'MIT' }],
    });
    write('app/node_modules/silent/package.json', { name: 'silent', version: '1.0.0' });
    mkdirSync(join(root, 'app/apps/node_modules/@o'), { recursive: true });
    symlinkSync(join(root, store), join(root, 'app/apps/node_modules/@o/filter'));
    expect(readInventory(root)).toEqual({
      status: STATUS,
      copyrights: ['tini'],
      npm: [
        INVENTORY.npm[0],
        { name: 'old', version: '1.0.0', license: '[{"type":"MIT"}]' },
        { name: 'silent', version: '1.0.0', license: 'none' },
      ],
    });
  });

  it('is started without a network, and only gets one to ask Debian', () => {
    const calls: { line: string; input: string | undefined }[] = [];
    const tools = createImageTools('/ca.crt', (command, args, input) => {
      calls.push({ line: [command, ...args].join(' '), input });
      return Buffer.from(input === undefined ? JSON.stringify(INVENTORY) : INDEX);
    });
    expect(tools.inventory('image')).toEqual(INVENTORY);
    expect(tools.sourceIndexes('image')).toBe(INDEX);
    expect(calls[0]?.line).toContain('--network=none --read-only --cap-drop=ALL');
    expect(calls[1]?.line).toContain('--volume=/ca.crt:/run/ca.crt:ro');
    // Signatures stay on: nothing may allow an archive without one.
    expect(calls[1]?.input).toContain('APT::Update::Error-Mode "any"');
    expect(calls[1]?.input).not.toMatch(/insecure|unauthenticated|trusted=/i);
  });

  it('has its SBOM in the archive', () => {
    const answers = new Map<string, unknown>([
      ['index.json', { manifests: [{ digest: 'sha256:1' }] }],
      [
        'blobs/sha256/1',
        {
          manifests: [
            { digest: 'sha256:2' },
            {
              digest: 'sha256:3',
              annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
            },
          ],
        },
      ],
      [
        'blobs/sha256/3',
        {
          layers: [
            {
              digest: 'sha256:4',
              annotations: { 'in-toto.io/predicate-type': 'https://slsa.dev/provenance/v1' },
            },
            {
              digest: 'sha256:5',
              annotations: { 'in-toto.io/predicate-type': 'https://spdx.dev/Document' },
            },
          ],
        },
      ],
      ['blobs/sha256/5', SBOM],
    ]);
    const tools = createImageTools('', (_command, args) =>
      JSON.stringify(answers.get(args.at(-1) ?? '')),
    );
    expect(tools.sbom('image.tar')).toEqual(SBOM);
    answers.set('blobs/sha256/3', {});
    expect(() => tools.sbom('image.tar')).toThrow('has no SBOM');
    answers.set('index.json', {});
    expect(() => tools.sbom('image.tar')).toThrow('has no image');
  });

  it('gets a list next to it, or is not accepted', () => {
    const lines: string[] = [];
    writeFileSync(join(root, 'npm.json'), JSON.stringify(RECORDED));
    const context = (sbom: unknown) =>
      ({
        env: {
          LOCAL_IMAGE: 'image',
          ARCHIVE: 'image.tar',
          NPM_SOURCES: join(root, 'npm.json'),
          SOURCES: join(root, 'sources.json'),
        },
        images: { inventory: () => INVENTORY, sourceIndexes: () => INDEX, sbom: () => sbom },
        log: (line: string) => lines.push(line),
      }) as unknown as Context;
    expect(() => COMMANDS.inventory?.(context({}))).toThrow('do not match');
    expect(existsSync(join(root, 'sources.json'))).toBe(false);
    COMMANDS.inventory?.(context(SBOM));
    expect(parseSourceList(readFileSync(join(root, 'sources.json'), 'utf8'))).toEqual(LIST);
    expect(lines.join()).toContain(describeArtifact(LIST).digest);
  });
});

describe('the recorded sources of npm packages', () => {
  it('name each package once, with a commit', () => {
    const recorded = JSON.parse(
      readFileSync(new URL('../../release/npm-sources.json', import.meta.url), 'utf8'),
    ) as readonly RecordedSource[];
    const packages = recorded.flatMap((source) => source.packages);
    expect(new Set(packages).size).toBe(packages.length);
    for (const source of recorded) {
      expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(source.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(source.size).toBeGreaterThan(0);
    }
  });
});
