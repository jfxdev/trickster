import {
  PluginAcquisitionError,
  PluginManagementError,
  type ArchiveApproval,
  type ArtifactSelection,
  type PluginAcquisitionReason,
} from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GITHUB_ASSET_ROUTE,
  GITHUB_FILE_ROUTE,
  GITHUB_FILES,
  GITHUB_RELEASE_ROUTE,
  githubSelection,
  NPM,
  NPM_TARBALL_ROUTE,
  NPM_VERSION_ROUTE,
  npmSelection,
  openAcquisition,
  publishGithub,
  publishNpm,
  SIGNATURE,
  SOURCE_HOSTS,
} from '../support/acquisition.js';
import { integrityOf, pluginArchive, sha256Of, tgz } from '../support/archive.js';
import {
  OTHER,
  reply,
  startFixtureNetwork,
  type FixtureNetwork,
  type Handler,
} from '../support/fixture-network.js';
import { dataDirectory, executed, forgetRuns, pluginPackage } from '../support/plugin-store.js';

type Opened = Awaited<ReturnType<typeof openAcquisition>>;

const MIB = 1024 * 1024;
let network: FixtureNetwork;
let data: ReturnType<typeof dataDirectory>;
const opened: Opened[] = [];

beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
afterAll(() => network.close());
beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(async () => {
  for (const { acquisition, manager } of opened.splice(0)) {
    await acquisition.close();
    await manager.close();
  }
  network.reset();
  data.remove();
  // Nothing in this file may ever run a plugin.
  expect(executed()).toEqual([]);
});

async function open(options?: Parameters<typeof openAcquisition>[2]): Promise<Opened> {
  const under = await openAcquisition(data, network, options);
  opened.push(under);
  return under;
}
const approve = (archive: Uint8Array): ArchiveApproval => ({
  trusted: true,
  archive: sha256Of(archive),
});
const local = (content: Uint8Array | AsyncIterable<Uint8Array>): ArtifactSelection => ({
  type: 'local',
  content,
});

/** Checks that nothing sensitive got into the error, whatever its reason. */
async function reasonOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PluginAcquisitionError || error instanceof PluginManagementError)) {
    throw new Error(`unexpected: ${String(error)}`);
  }
  expect(`${error.message} ${String(error.cause)}`).not.toMatch(/https?:|secret|\.example/);
  return error.reason;
}

const archive = pluginArchive();
const { digests, manifest, artifact } = pluginPackage();

describe('previewing', () => {
  it('describes a package of npm and keeps nothing', async () => {
    publishNpm(network, archive);
    const { acquisition } = await open();
    const preview = await acquisition.preview(npmSelection);
    expect(preview).toMatchObject({
      source: {
        type: 'npm',
        registry: NPM,
        package: '@owner/plugin',
        version: '1.0.0',
        integrity: integrityOf(archive),
      },
      archive: { bytes: archive.length, entries: 2 },
      integrity: {
        sha256: sha256Of(archive),
        sha512: integrityOf(archive),
        published: 'verified',
        expected: 'absent',
      },
      plugin: {
        ...digests,
        manifest: { id: 'sample', version: '1.0.0', allowedHosts: ['files.sample.example'] },
        manifestBytes: manifest.length,
        artifactBytes: artifact.length,
      },
      installation: 'new',
    });
    // Plain data, for an API to send.
    expect(JSON.parse(JSON.stringify(preview))).toEqual(preview);
    expect(data.files()).toEqual([]);
    expect(network.received.map(({ method, host, url }) => [method, host, url])).toEqual([
      ['GET', NPM, '/@owner%2Fplugin/1.0.0'],
      ['GET', NPM, '/@owner/plugin/-/plugin-1.0.0.tgz'],
    ]);
    expect(network.received[1]?.headers).toMatchObject({ 'accept-encoding': 'identity' });
    expect(network.received[1]?.headers).not.toHaveProperty('authorization');
  });

  it('describes a file of a GitHub release, without its signed URL', async () => {
    publishGithub(network, archive);
    const { acquisition, logger } = await open();
    const preview = await acquisition.preview(githubSelection, { expected: sha256Of(archive) });
    expect(preview).toMatchObject({
      source: { ...githubSelection, assetSha256: sha256Of(archive) },
      integrity: { published: 'verified', expected: 'verified' },
    });
    expect(network.paths(GITHUB_FILES)).toEqual([`/files/7?sig=${SIGNATURE}`]);
    expect(JSON.stringify([preview, logger.entries])).not.toContain(SIGNATURE);
  });

  it('describes an upload, in one piece or as a stream', async () => {
    const { acquisition } = await open();
    async function* upload() {
      for (let at = 0; at < archive.length; at += 100) {
        yield await Promise.resolve(archive.subarray(at, at + 100));
      }
    }
    const whole = await acquisition.preview(local(archive));
    expect(whole).toMatchObject({
      source: { type: 'local' },
      integrity: { published: 'absent', expected: 'absent' },
    });
    await expect(acquisition.preview(local(upload()))).resolves.toEqual(whole);
    expect(network.connections).toEqual([]);
  });

  it('says that nobody vouches for an older file of GitHub', async () => {
    publishGithub(network, archive, { digest: null });
    const { acquisition } = await open();
    await expect(acquisition.preview(githubSelection)).resolves.toMatchObject({
      integrity: { published: 'absent', expected: 'absent' },
    });
  });

  it('says how a package relates to what is installed', async () => {
    const { acquisition } = await open();
    const stateOf = async (content: Uint8Array) =>
      (await acquisition.preview(local(content))).installation;
    await acquisition.install(local(archive), approve(archive));
    await expect(stateOf(archive)).resolves.toBe('installed');
    await expect(stateOf(pluginArchive({}, 'changed'))).resolves.toBe('conflict');
    await expect(stateOf(pluginArchive({ version: '1.1.0' }))).resolves.toBe('new-version');
    await expect(stateOf(pluginArchive({ id: 'other' }))).resolves.toBe('new');
  });
});

describe('installing', () => {
  it.each([
    [
      'npm',
      npmSelection,
      () => {
        publishNpm(network, archive);
      },
    ],
    [
      'GitHub',
      githubSelection,
      () => {
        publishGithub(network, archive);
      },
    ],
    ['an upload', local(archive), () => undefined],
  ])(
    'stores what was approved, from %s, but does not enable it',
    async (_name, selection, publish) => {
      publish();
      const { acquisition } = await open();
      const { status, source, integrity } = await acquisition.install(selection, {
        ...approve(archive),
        expected: digests,
      });
      expect(integrity.expected).toBe('verified');
      expect(status).toMatchObject({
        restartRequired: false,
        plugins: [
          { id: 'sample', enabled: false, versions: [{ version: '1.0.0', ...digests, source }] },
        ],
      });
    },
  );

  it.each<[string, unknown]>([
    ['is missing', undefined],
    ['is refused', { trusted: false, archive: sha256Of(archive) }],
    ['is not a confirmation', { trusted: 'true', archive: sha256Of(archive) }],
    ['names no archive', { trusted: true }],
    ['names something else', { trusted: true, archive: 'secret' }],
  ])(
    'needs an approval, before anybody is contacted; one that %s will not do',
    async (_n, approval) => {
      publishNpm(network, archive);
      const { acquisition } = await open();
      const installing = acquisition.install(npmSelection, approval as ArchiveApproval);
      await expect(reasonOf(installing)).resolves.toBe('NOT_APPROVED');
      expect(network.connections).toEqual([]);
    },
  );

  it.each([
    ['sha256sum', sha256Of(archive).toUpperCase()],
    ['GitHub', `sha256:${sha256Of(archive)}`],
    ['npm', integrityOf(archive)],
  ])('accepts the digest as %s writes it', async (_name, digest) => {
    const { acquisition } = await open();
    await expect(
      acquisition.install(local(archive), { trusted: true, archive: digest }),
    ).resolves.toMatchObject({ status: { plugins: [{ id: 'sample' }] } });
  });

  it('changes nothing when it is repeated', async () => {
    publishNpm(network, archive);
    const { acquisition } = await open();
    const first = await acquisition.install(npmSelection, approve(archive));
    const second = await acquisition.install(npmSelection, approve(archive));
    expect(second.status).toEqual(first.status);
  });

  it('refuses other content for an installed version, and keeps the installed one', async () => {
    const { acquisition, manager } = await open();
    await acquisition.install(local(archive), approve(archive));
    const before = await manager.status();
    const other = pluginArchive({}, 'changed');
    await expect(reasonOf(acquisition.install(local(other), approve(other)))).resolves.toBe(
      'VERSION_CONFLICT',
    );
    await expect(manager.status()).resolves.toEqual(before);
  });

  it('stops at the limits of the store', async () => {
    const { acquisition } = await open({ limits: { maxPlugins: 1 } });
    await acquisition.install(local(archive), approve(archive));
    const other = pluginArchive({ id: 'other' });
    await expect(reasonOf(acquisition.install(local(other), approve(other)))).resolves.toBe(
      'QUOTA_EXCEEDED',
    );
  });

  it('leaves the verdict on the plugin to the manager', async () => {
    const { acquisition } = await open();
    const incompatible = pluginArchive({ sdk: '^9.0.0' });
    await expect(
      reasonOf(acquisition.install(local(incompatible), approve(incompatible))),
    ).resolves.toBe('SDK_INCOMPATIBLE');
    const mismatch = {
      ...approve(archive),
      expected: { ...digests, artifactSha256: '0'.repeat(64) },
    };
    await expect(reasonOf(acquisition.install(local(archive), mismatch))).resolves.toBe(
      'DIGEST_MISMATCH',
    );
    expect(data.files()).toEqual([]);
  });
});

describe('selections', () => {
  const npm = (change: object) => ({ ...npmSelection, ...change });
  const github = (change: object) => ({ ...githubSelection, ...change });
  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a URL', { type: 'url', url: 'https://secret.example/plugin.tgz' }],
    ['a path', { type: 'local', path: '/etc/passwd' }],
    ['a path as content', { type: 'local', content: '/etc/passwd' }],
    ['a range', npm({ version: '^1.0.0' })],
    ['a tag of npm', npm({ version: 'latest' })],
    ['half a version', npm({ version: '1.0' })],
    ['no version', { type: 'npm', package: 'plugin' }],
    ['a Git dependency', npm({ package: 'github:owner/plugin' })],
    ['a package with a parent', npm({ package: '../plugin' })],
    ['a package with a path', npm({ package: 'plugin/../other' })],
    ['another registry', npm({ registry: 'secret.example' })],
    ['a repository without an owner', github({ repository: 'plugin' })],
    ['a repository that is a parent', github({ repository: 'owner/..' })],
    ['a repository that is a directory', github({ repository: 'owner/.' })],
    ['a repository URL', github({ repository: 'https://secret.example/owner/plugin' })],
    ['no file', { type: 'github', repository: 'owner/plugin', tag: 'v1.0.0' }],
    ['a file with a path', github({ asset: '../plugin.tgz' })],
    ['an extra field', github({ token: 'secret' })],
    ['a digest', github({ assetSha256: sha256Of(archive) })],
  ])('refuse %s, before anybody is contacted', async (_name, selection) => {
    const { acquisition } = await open();
    const chosen = selection as ArtifactSelection;
    await expect(reasonOf(acquisition.preview(chosen))).resolves.toBe('SELECTION_INVALID');
    await expect(reasonOf(acquisition.install(chosen, approve(archive)))).resolves.toBe(
      'SELECTION_INVALID',
    );
    expect(network.connections).toEqual([]);
  });

  it('refuse an expected digest that is none', async () => {
    const { acquisition } = await open();
    const preview = acquisition.preview(local(archive), { expected: `sha1:${'0'.repeat(40)}` });
    await expect(reasonOf(preview)).resolves.toBe('SELECTION_INVALID');
  });
});

describe('integrity', () => {
  const other = pluginArchive({}, 'replaced');

  it('refuses an archive that is not the published one, although it is a valid plugin', async () => {
    const { acquisition } = await open();
    publishNpm(network, other, { integrity: integrityOf(archive) });
    publishGithub(network, other, { digest: `sha256:${sha256Of(archive)}` });
    for (const selection of [npmSelection, githubSelection]) {
      await expect(reasonOf(acquisition.preview(selection))).resolves.toBe('DIGEST_MISMATCH');
      // Approving the wrong one does not help either.
      await expect(reasonOf(acquisition.install(selection, approve(other)))).resolves.toBe(
        'DIGEST_MISMATCH',
      );
    }
    expect(data.files()).toEqual([]);
  });

  it('refuses an archive that is not the approved one, although it is the published one', async () => {
    const { acquisition } = await open();
    publishNpm(network, other);
    publishGithub(network, other, { digest: null });
    for (const selection of [npmSelection, githubSelection, local(other)]) {
      await expect(reasonOf(acquisition.install(selection, approve(archive)))).resolves.toBe(
        'DIGEST_MISMATCH',
      );
    }
    expect(data.files()).toEqual([]);
  });

  it('is checked before the archive is opened', async () => {
    const { acquisition } = await open();
    const broken = Buffer.from('not an archive');
    await expect(
      reasonOf(acquisition.preview(local(broken), { expected: sha256Of(archive) })),
    ).resolves.toBe('DIGEST_MISMATCH');
    await expect(reasonOf(acquisition.preview(local(broken)))).resolves.toBe('ARCHIVE_INVALID');
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['SHA-1 only', 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='],
    ['a truncated digest', 'sha512-AAAA'],
    ['two that differ', `${integrityOf(archive)} ${integrityOf(other)}`],
  ])('is not trusted to npm when it publishes %s', async (_name, integrity) => {
    publishNpm(network, archive, { integrity });
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.install(npmSelection, approve(archive)))).resolves.toBe(
      'INTEGRITY_MISSING',
    );
    expect(network.received).toHaveLength(1);
  });
});

describe('sources', () => {
  const answers = (route: string, handler: Handler) => () => {
    publishNpm(network, archive);
    publishGithub(network, archive);
    network.routes.set(route, handler);
  };
  const moved = (location: string) => reply(302, '', { location });
  it.each<[string, ArtifactSelection, () => void, PluginAcquisitionReason]>([
    ['an unknown version', npmSelection, answers(NPM_VERSION_ROUTE, reply(404)), 'NOT_FOUND'],
    ['an unknown release', githubSelection, answers(GITHUB_RELEASE_ROUTE, reply(404)), 'NOT_FOUND'],
    ['a deleted file', githubSelection, answers(GITHUB_ASSET_ROUTE, reply(404)), 'NOT_FOUND'],
    ['a deleted tarball', npmSelection, answers(NPM_TARBALL_ROUTE, reply(410)), 'NOT_FOUND'],
    [
      'a renamed repository',
      githubSelection,
      answers(
        GITHUB_RELEASE_ROUTE,
        moved('https://api.github.com/repositories/1/releases/tags/v1'),
      ),
      'NOT_FOUND',
    ],
    [
      'a file that is not there',
      githubSelection,
      () => {
        publishGithub(network, archive, { name: 'x' });
      },
      'NOT_FOUND',
    ],
    [
      'an unfinished upload',
      githubSelection,
      () => {
        publishGithub(network, archive, { state: 'starter' });
      },
      'NOT_FOUND',
    ],
    [
      'another package',
      npmSelection,
      () => {
        publishNpm(network, archive, {}, { name: 'other' });
      },
      'SOURCE_INVALID',
    ],
    [
      'another version',
      npmSelection,
      () => {
        publishNpm(network, archive, {}, { version: '1.0.1' });
      },
      'SOURCE_INVALID',
    ],
    [
      'another release',
      githubSelection,
      () => {
        publishGithub(network, archive, {}, { tag_name: 'v2' });
      },
      'SOURCE_INVALID',
    ],
    [
      'no description',
      npmSelection,
      answers(NPM_VERSION_ROUTE, reply(200, '{}')),
      'SOURCE_INVALID',
    ],
    [
      'a page',
      npmSelection,
      answers(NPM_VERSION_ROUTE, reply(200, '<html>secret')),
      'SOURCE_INVALID',
    ],
    ['an odd status', npmSelection, answers(NPM_VERSION_ROUTE, reply(202)), 'SOURCE_INVALID'],
    [
      'a refusal',
      githubSelection,
      answers(GITHUB_RELEASE_ROUTE, reply(403, 'secret')),
      'SOURCE_REFUSED',
    ],
    ['a server error', npmSelection, answers(NPM_VERSION_ROUTE, reply(500)), 'SOURCE_UNAVAILABLE'],
    [
      'an oversized description',
      npmSelection,
      answers(NPM_VERSION_ROUTE, reply(200, Buffer.alloc(2 * MIB + 1))),
      'TOO_LARGE',
    ],
    [
      'an oversized archive',
      npmSelection,
      answers(NPM_TARBALL_ROUTE, reply(200, Buffer.alloc(16 * MIB + 1))),
      'TOO_LARGE',
    ],
    [
      'an announced oversized archive',
      githubSelection,
      () => {
        publishGithub(network, archive, { size: 16 * MIB + 1 });
      },
      'TOO_LARGE',
    ],
  ])('report %s', async (_name, selection, publish, reason) => {
    publish();
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(selection))).resolves.toBe(reason);
  });

  it.each<[string, () => void]>([
    [
      'a tarball elsewhere',
      () => {
        publishNpm(network, archive, { tarball: `https://${OTHER}/x` });
      },
    ],
    [
      'a tarball over HTTP',
      () => {
        publishNpm(network, archive, { tarball: `http://${NPM}/x` });
      },
    ],
    [
      'a tarball on another port',
      () => {
        publishNpm(network, archive, { tarball: `https://${NPM}:8443/x` });
      },
    ],
    [
      'a tarball with credentials',
      () => {
        publishNpm(network, archive, { tarball: `https://a:secret@${NPM}/x` });
      },
    ],
    [
      'no tarball URL',
      () => {
        publishNpm(network, archive, { tarball: 'plugin.tgz' });
      },
    ],
    ['a redirect elsewhere', answers(NPM_TARBALL_ROUTE, moved(`https://${OTHER}/x`))],
    ['a redirect to HTTP', answers(NPM_TARBALL_ROUTE, moved(`http://${NPM}/x`))],
    ['a redirect to an address', answers(NPM_TARBALL_ROUTE, moved('https://169.254.169.254/'))],
    [
      'a private address',
      () => {
        publishNpm(network, archive);
        network.dns.set(NPM, ['10.0.0.1']);
      },
    ],
    [
      'one private address among others',
      () => {
        publishNpm(network, archive);
        network.dns.set(NPM, ['93.184.215.14', '127.0.0.1']);
      },
    ],
  ])('are not followed to %s', async (_name, publish) => {
    publish();
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(npmSelection))).resolves.toBe('DESTINATION_REFUSED');
    expect(network.paths(OTHER)).toEqual([]);
    expect(network.connections.every(({ address }) => address === '93.184.215.14')).toBe(true);
  });

  it('are resolved again for every hop, so a later answer is checked too', async () => {
    publishGithub(network, archive);
    network.dns.set(GITHUB_FILES, ['192.168.1.1']);
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(githubSelection))).resolves.toBe(
      'DESTINATION_REFUSED',
    );
    expect(network.paths(GITHUB_FILES)).toEqual([]);
  });

  it('are not followed in circles', async () => {
    publishGithub(network, archive);
    network.routes.set(GITHUB_FILE_ROUTE, moved(`https://${GITHUB_FILE_ROUTE}?sig=${SIGNATURE}`));
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(githubSelection))).resolves.toBe(
      'SOURCE_UNAVAILABLE',
    );
    expect(network.paths(GITHUB_FILES)).toHaveLength(3);
  });

  it('are left alone for as long as they ask', async () => {
    publishNpm(network, archive);
    network.routes.set(NPM_VERSION_ROUTE, reply(429, '', { 'retry-after': '120' }));
    const { acquisition, logger } = await open();
    const limited = acquisition.preview(npmSelection);
    await expect(limited).rejects.toMatchObject({ reason: 'RATE_LIMITED', retryAfterMs: 120_000 });
    await expect(reasonOf(acquisition.preview(npmSelection))).resolves.toBe('RATE_LIMITED');
    expect(network.received).toHaveLength(1);
    expect(logger.entries).toContainEqual(
      expect.objectContaining({ message: 'plugin source health changed' }),
    );
    // The other one is not affected.
    publishGithub(network, archive);
    await expect(acquisition.preview(githubSelection)).resolves.toMatchObject({});
  });

  it('are asked again when a download is interrupted', async () => {
    publishNpm(network, archive);
    let attempts = 0;
    network.routes.set(NPM_TARBALL_ROUTE, (request, response) => {
      attempts += 1;
      if (attempts > 1) {
        reply(200, archive)(request, response);
        return;
      }
      response.writeHead(200, { 'content-length': archive.length });
      response.write(archive.subarray(0, 100), () => response.destroy());
    });
    const { acquisition } = await open();
    await expect(acquisition.preview(npmSelection)).resolves.toMatchObject({
      integrity: { published: 'verified' },
    });
    expect(attempts).toBe(2);
  });

  it('cannot pass off half a download as a whole one', async () => {
    // Without a length, HTTP cannot tell that something is missing.
    publishNpm(network, archive);
    network.routes.set(NPM_TARBALL_ROUTE, (_request, response) => {
      response.useChunkedEncodingByDefault = false;
      response.removeHeader('content-length');
      response.end(archive.subarray(0, 100));
    });
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(npmSelection))).resolves.toBe('DIGEST_MISMATCH');
  });
});

describe('ending an acquisition', () => {
  /** Begins to answer and never finishes. */
  const stall = (route: string) => {
    publishNpm(network, archive);
    return new Promise<void>((resolve) => {
      network.routes.set(route, (_request, response) => {
        response.writeHead(200);
        response.write('x', () => {
          resolve();
        });
      });
    });
  };
  const never: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
  };

  it.each([
    ['the description', NPM_VERSION_ROUTE],
    ['the archive', NPM_TARBALL_ROUTE],
  ])('works while %s is being downloaded', async (_name, route) => {
    const stalled = stall(route);
    const controller = new AbortController();
    const { acquisition } = await open();
    const installing = acquisition.install(npmSelection, approve(archive), controller);
    await Promise.race([stalled, installing]);
    controller.abort();
    await expect(reasonOf(installing)).resolves.toBe('CANCELLED');
    expect(data.files()).toEqual([]);
  });

  it('works before it has begun, and during an upload', async () => {
    const { acquisition } = await open();
    const cancelled = { signal: AbortSignal.abort() };
    await expect(reasonOf(acquisition.preview(npmSelection, cancelled))).resolves.toBe('CANCELLED');
    expect(network.connections).toEqual([]);
    const controller = new AbortController();
    const preview = acquisition.preview(local(never), controller);
    controller.abort();
    await expect(reasonOf(preview)).resolves.toBe('CANCELLED');
  });

  it('happens by itself after a while', async () => {
    void stall(NPM_TARBALL_ROUTE);
    const { acquisition } = await open({ timeoutMs: 300 });
    await expect(reasonOf(acquisition.preview(npmSelection))).resolves.toBe('TIMEOUT');
    await expect(reasonOf(acquisition.preview(local(never)))).resolves.toBe('TIMEOUT');
  });

  it('happens to a preview even while it looks into the store', async () => {
    const controller = new AbortController();
    const { acquisition } = await open({
      wrap: (inner) => ({
        ...inner,
        status: () => {
          controller.abort();
          return inner.status();
        },
      }),
    });
    await expect(reasonOf(acquisition.preview(local(archive), controller))).resolves.toBe(
      'CANCELLED',
    );
  });

  it('happens to an upload that never lets go', async () => {
    const { acquisition } = await open({ timeoutMs: 100 });
    const empty = new Uint8Array();
    const busy = local({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: false, value: empty }),
      }),
    });
    await expect(reasonOf(acquisition.preview(busy))).resolves.toBe('TIMEOUT');
  });

  it('is not needed for an upload that reuses its buffer', async () => {
    const { acquisition } = await open();
    async function* upload() {
      const buffer = new Uint8Array(1);
      for (const byte of archive) {
        buffer[0] = byte;
        yield await Promise.resolve(buffer);
      }
    }
    await expect(
      acquisition.preview(local(upload()), { expected: sha256Of(archive) }),
    ).resolves.toMatchObject({ integrity: { expected: 'verified' } });
  });

  it('reports an upload that breaks off or is too large, and stops reading it', async () => {
    const { acquisition } = await open();
    const stop = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }));
    const upload = (next: () => Promise<IteratorResult<Uint8Array, undefined>>) =>
      local({ [Symbol.asyncIterator]: () => ({ next, return: stop }) });
    const broken = upload(() => Promise.reject(new Error('secret')));
    await expect(reasonOf(acquisition.preview(broken))).resolves.toBe('SOURCE_UNAVAILABLE');
    const piece = Buffer.alloc(MIB);
    const endless = upload(() => Promise.resolve({ done: false, value: piece }));
    await expect(reasonOf(acquisition.preview(endless))).resolves.toBe('TOO_LARGE');
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('is what closing does, and waits for', async () => {
    const { acquisition } = await open();
    const running = [1, 2].map(() => reasonOf(acquisition.preview(local(never))));
    await expect(reasonOf(acquisition.preview(local(archive)))).resolves.toBe('BUSY');
    await acquisition.close();
    await expect(Promise.all(running)).resolves.toEqual(['CANCELLED', 'CANCELLED']);
    await expect(reasonOf(acquisition.preview(local(archive)))).resolves.toBe('CANCELLED');
  });

  it('makes room for the next one', async () => {
    const { acquisition } = await open();
    for (let count = 0; count < 5; count += 1) {
      await expect(reasonOf(acquisition.preview(local(tgz([]))))).resolves.toBe('LAYOUT_INVALID');
    }
  });

  it('does not undo an installation that has reached the store', async () => {
    const controller = new AbortController();
    const { acquisition, manager } = await open({
      wrap: (inner) => ({
        ...inner,
        install: (request) => {
          controller.abort();
          return inner.install(request);
        },
      }),
    });
    await acquisition.install(local(archive), approve(archive), controller);
    expect(controller.signal.aborted).toBe(true);
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ id: 'sample' }] });
  });
});
