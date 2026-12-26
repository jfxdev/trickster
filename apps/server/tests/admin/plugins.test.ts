import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import type {
  PluginDto,
  PluginInstallationDto,
  PluginPreviewDto,
  PluginsResponseDto,
} from '../../src/contract.js';
import {
  githubSelection,
  NPM_TARBALL_ROUTE,
  NPM_VERSION_ROUTE,
  npmSelection,
  publishGithub,
  publishNpm,
  SIGNATURE,
  SOURCE_HOSTS,
} from '../support/acquisition.js';
import { approvalOf, codeOf, createAdminHarness, type Access } from '../support/admin.js';
import { integrityOf, pluginArchive, sha256Of, tgz } from '../support/archive.js';
import { reply, startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import { executed, forgetRuns } from '../support/plugin-store.js';

const harness = createAdminHarness();
const { start, restart } = harness;
let network: FixtureNetwork;
beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
beforeEach(forgetRuns);
afterEach(async () => {
  await harness.reset();
  network.reset();
});
afterAll(async () => {
  await network.close();
  harness.remove();
});

const online = () => ({ network: network.overrides });
const only = ({ plugins }: PluginsResponseDto): PluginDto => {
  const [plugin] = plugins;
  if (plugin === undefined || plugins.length > 1) throw new Error('not exactly one plugin');
  return plugin;
};

describe.each<Access>(['password', 'session'])('an operator with a %s', (access) => {
  it('previews, approves, installs, enables, updates, rolls back and removes a plugin', async () => {
    // Node.js runs a module only once per content, so each run has its own.
    publishNpm(network, pluginArchive({}, access));
    const first = await start(online(), access);
    expect(await first.state()).toEqual({
      mode: 'managed',
      restartRequired: false,
      plugins: [],
      removed: [],
    });

    const previewed = await first.send('POST', '/plugin-previews', { source: npmSelection });
    expect(previewed.statusCode).toBe(200);
    const preview = previewed.json<PluginPreviewDto>();
    expect(preview).toMatchObject({
      installation: 'new',
      plugin: { id: 'sample', version: '1.0.0' },
      integrity: { published: 'verified', expected: 'absent', limitations: [] },
      approval: { status: 'required' },
    });
    expect((await first.state()).plugins).toEqual([]);

    const installed = await first.send('POST', '/plugin-installations', {
      source: npmSelection,
      approval: { trusted: true, archiveDigest: preview.approval.archiveDigest },
    });
    expect(installed.statusCode).toBe(200);
    const installation = installed.json<PluginInstallationDto>();
    expect(installation).toMatchObject({
      approval: { status: 'given', archiveDigest: preview.approval.archiveDigest },
      integrity: { expected: 'verified' },
      state: { restartRequired: false, plugins: [{ state: 'disabled', activeVersion: null }] },
    });

    const enabled = await first.send('POST', '/plugins/sample/enable');
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'activation-pending', enabled: true, pendingActivation: true }],
    });
    expect(executed()).toEqual([]);

    const second = await restart(online(), access);
    expect(executed()).toEqual(['sample@1.0.0']);
    expect(only(await second.state())).toMatchObject({ state: 'active', activeVersion: '1.0.0' });

    const { state } = await second.install(pluginArchive({ version: '1.1.0' }, access));
    expect(only(state)).toMatchObject({ state: 'active', desiredVersion: '1.0.0' });
    const updated = await second.send('POST', '/plugins/sample/update', {
      version: '1.1.0',
      approval: approvalOf(only(state), '1.1.0'),
    });
    expect(updated.json()).toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'version-pending', desiredVersion: '1.1.0', previousVersion: '1.0.0' }],
    });

    const third = await restart(online(), access);
    expect(executed()).toEqual(['sample@1.0.0', 'sample@1.1.0']);
    const back = await third.send('POST', '/plugins/sample/rollback', { version: '1.0.0' });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({
      restartRequired: true,
      plugins: [{ desiredVersion: '1.0.0', previousVersion: null, activeVersion: '1.1.0' }],
    });

    const fourth = await restart(online(), access);
    const pruned = await fourth.send('DELETE', '/plugins/sample/versions/1.1.0');
    expect(only(pruned.json()).versions.map(({ version }) => version)).toEqual(['1.0.0']);

    const disabled = await fourth.send('POST', '/plugins/sample/disable');
    expect(disabled.json()).toMatchObject({ restartRequired: true, plugins: [{ enabled: false }] });
    const removed = await fourth.send('DELETE', '/plugins/sample');
    expect(removed.json()).toMatchObject({
      restartRequired: true,
      plugins: [],
      removed: [{ id: 'sample', version: '1.0.0', state: 'stopped', activeCalls: 0 }],
    });
    expect(await (await restart(online(), access)).state()).toMatchObject({
      restartRequired: false,
      removed: [],
    });
  });

  it('gets one plugin with its origin and what is known about it', async () => {
    const { install, send } = await start({}, access);
    await install(pluginArchive());
    const response = await send('GET', '/plugins/sample');
    expect(response.json()).toMatchObject({
      id: 'sample',
      versions: [
        {
          source: { type: 'local' },
          integrity: { published: 'absent', limitations: ['UPLOADED'] },
          publisher: { identity: 'unverified', limitations: ['UPLOADED'] },
        },
      ],
    });
    for (const url of ['/plugins/none', '/plugins/..%2f..%2fetc']) {
      const missing = await send('GET', url);
      expect(missing.statusCode).toBe(404);
      expect(codeOf(missing)).toBe('UNKNOWN_PLUGIN');
      expect(missing.body).not.toContain('etc');
    }
  });
});

describe('integrity, publisher and approval', () => {
  it('are told apart for a package of npm', async () => {
    const archive = pluginArchive();
    publishNpm(network, archive);
    const { send } = await start(online());
    const preview = (
      await send('POST', '/plugin-previews', {
        source: npmSelection,
        expectedDigest: integrityOf(archive),
      })
    ).json<PluginPreviewDto>();
    expect(preview.integrity).toEqual({
      sha256: sha256Of(archive),
      sha512: integrityOf(archive),
      published: 'verified',
      expected: 'verified',
      limitations: [],
    });
    // Everything that can match does, and still nobody knows who has made it, or has approved it.
    expect(preview.publisher).toEqual({
      identity: 'unverified',
      limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
    });
    expect(preview.approval).toEqual({ status: 'required', archiveDigest: sha256Of(archive) });
  });

  it('say so if GitHub publishes no digest, also after the installation', async () => {
    const archive = pluginArchive();
    publishGithub(network, archive, { digest: null });
    const { send, logs } = await start(online());
    const preview = await send('POST', '/plugin-previews', { source: githubSelection });
    expect(preview.json()).toMatchObject({
      integrity: { published: 'absent', limitations: ['NO_PUBLISHED_DIGEST'] },
      publisher: { identity: 'unverified', limitations: ['GITHUB_ATTESTATION_NOT_CHECKED'] },
    });
    const installed = await send('POST', '/plugin-installations', {
      source: githubSelection,
      approval: { trusted: true, archiveDigest: `sha256:${sha256Of(archive)}` },
    });
    expect(only(installed.json<PluginInstallationDto>().state).versions[0]).toMatchObject({
      source: { type: 'github', assetSha256: sha256Of(archive) },
      integrity: { published: 'unknown', limitations: ['PUBLISHED_DIGEST_NOT_RECORDED'] },
      publisher: { identity: 'unverified' },
    });
    // GitHub leads to a signed address.
    expect(preview.body + installed.body + logs.text()).not.toContain(SIGNATURE);
  });
});

describe('an installation', () => {
  it('needs an explicit approval, and contacts nobody without one', async () => {
    const { send, upload, state } = await start(online());
    const archiveDigest = 'a'.repeat(64);
    for (const approval of [
      undefined,
      {},
      { trusted: true },
      { archiveDigest },
      { trusted: false, archiveDigest },
      { trusted: 'true', archiveDigest },
      { trusted: true, archiveDigest: '' },
    ]) {
      const response = await send('POST', '/plugin-installations', {
        source: npmSelection,
        approval,
      });
      expect(response.statusCode).toBe(400);
    }
    const text = await send('POST', '/plugin-installations', {
      source: npmSelection,
      approval: { trusted: true, archiveDigest: 'yes, all of them' },
    });
    expect([text.statusCode, codeOf(text)]).toEqual([422, 'NOT_APPROVED']);
    for (const query of [
      '',
      `?archiveDigest=${archiveDigest}`,
      '?trusted=true',
      `?archiveDigest=${archiveDigest}&trusted=false`,
      `?archiveDigest=${archiveDigest}&trusted=true&trusted=true`,
    ]) {
      const response = await upload(`/plugin-installations/upload${query}`, pluginArchive());
      expect(response.statusCode, query).toBe(400);
    }
    expect(network.connections).toEqual([]);
    expect((await state()).plugins).toEqual([]);
  });

  it('is refused if the source has other content than was approved', async () => {
    publishNpm(network, pluginArchive());
    const { send, state } = await start(online());
    const preview = await send('POST', '/plugin-previews', { source: npmSelection });
    const { archiveDigest } = preview.json<PluginPreviewDto>().approval;
    publishNpm(network, pluginArchive({}, 'replaced since the preview'));
    const response = await send('POST', '/plugin-installations', {
      source: npmSelection,
      approval: { trusted: true, archiveDigest },
    });
    expect([response.statusCode, codeOf(response)]).toEqual([422, 'DIGEST_MISMATCH']);
    expect((await state()).plugins).toEqual([]);
  });

  it('is refused for other content under an installed version, and can be repeated otherwise', async () => {
    const { install, upload } = await start();
    const { state } = await install(pluginArchive());
    expect((await install(pluginArchive())).state).toEqual(state);
    const other = pluginArchive({}, 'other');
    const preview = await upload('/plugin-previews/upload', other);
    expect(preview.json()).toMatchObject({ installation: 'conflict' });
    const response = await upload(
      `/plugin-installations/upload?trusted=true&archiveDigest=${sha256Of(other)}`,
      other,
    );
    expect([response.statusCode, codeOf(response)]).toEqual([409, 'VERSION_CONFLICT']);
  });
});

describe('what can be selected', () => {
  const REFUSED: readonly (readonly [string, object])[] = [
    ['a URL', { type: 'npm', package: 'https://evil.example/x.tgz', version: '1.0.0' }],
    ['a git dependency', { type: 'npm', package: 'git+ssh://x', version: '1.0.0' }],
    ['a tag instead of a version', { ...npmSelection, version: 'latest' }],
    ['a range', { ...npmSelection, version: '^1.0.0' }],
    ['another registry', { ...npmSelection, registry: 'registry.evil.example' }],
    ['a path in a repository', { ...githubSelection, repository: 'owner/..' }],
    ['a path in an asset', { ...githubSelection, asset: '../secret' }],
    ['a URL field', { type: 'url', url: 'https://evil.example' }],
    ['a file of the server', { type: 'local', path: '/etc/passwd' }],
    ['content in JSON', { type: 'local', content: 'x' }],
    ['a command', { ...npmSelection, scripts: 'rm -rf /' }],
  ];

  it('is one exact package, and no address, path or command', async () => {
    const { send } = await start(online());
    const approval = { trusted: true, archiveDigest: 'a'.repeat(64) };
    for (const [name, source] of REFUSED) {
      for (const response of [
        await send('POST', '/plugin-previews', { source }),
        await send('POST', '/plugin-installations', { source, approval }),
      ]) {
        expect(response.statusCode, name).toBe(400);
        expect(['BAD_REQUEST', 'SELECTION_INVALID'], name).toContain(codeOf(response));
        expect(response.body).not.toMatch(/evil|passwd|rm -rf/);
      }
    }
    expect(network.connections).toEqual([]);
  });

  it('is not something the source does not have, or answers strangely about', async () => {
    const { send } = await start(online());
    const preview = () => send('POST', '/plugin-previews', { source: npmSelection });
    network.routes.set(NPM_VERSION_ROUTE, reply(404));
    const missing = await preview();
    expect([missing.statusCode, codeOf(missing)]).toEqual([404, 'PACKAGE_NOT_FOUND']);

    publishNpm(network, pluginArchive(), { integrity: undefined });
    const unverifiable = await preview();
    expect([unverifiable.statusCode, codeOf(unverifiable)]).toEqual([422, 'INTEGRITY_MISSING']);

    publishNpm(network, pluginArchive(), { tarball: 'https://evil.example/x.tgz?token=hunter2' });
    const led = await preview();
    expect([led.statusCode, codeOf(led)]).toEqual([502, 'DESTINATION_REFUSED']);
    expect(led.body).not.toMatch(/evil|hunter2/);
  });

  it('is not an archive without a plugin', async () => {
    const { upload } = await start();
    for (const [archive, code] of [
      [Buffer.from('no archive'), 'ARCHIVE_INVALID'],
      [tgz([{ name: 'readme.md', content: 'x' }]), 'LAYOUT_INVALID'],
      [tgz([{ name: '../plugin.mjs', content: 'x' }]), 'ARCHIVE_UNSAFE'],
      [pluginArchive({ sdk: '^99.0.0' }), 'SDK_INCOMPATIBLE'],
    ] as const) {
      const response = await upload('/plugin-previews/upload', archive);
      expect([response.statusCode, codeOf(response)]).toEqual([422, code]);
    }
  });
});

describe('invalid changes', () => {
  it('are refused with a code, and change nothing', async () => {
    const { install, send, state } = await start();
    await install(pluginArchive());
    const { state: before } = await install(pluginArchive({ version: '2.0.0' }));
    const approval = approvalOf(only(before), '2.0.0');
    for (const [method, path, body, status, code] of [
      ['POST', '/plugins/none/enable', undefined, 404, 'UNKNOWN_PLUGIN'],
      ['POST', '/plugins/none/disable', undefined, 404, 'UNKNOWN_PLUGIN'],
      ['DELETE', '/plugins/none', undefined, 404, 'UNKNOWN_PLUGIN'],
      ['DELETE', '/plugins/sample/versions/9.9.9', undefined, 404, 'UNKNOWN_VERSION'],
      ['DELETE', '/plugins/sample/versions/1.0.0', undefined, 409, 'VERSION_IN_USE'],
      ['POST', '/plugins/sample/rollback', { version: '2.0.0' }, 409, 'ROLLBACK_UNAVAILABLE'],
      ['POST', '/plugins/sample/rollback', undefined, 400, 'BAD_REQUEST'],
      ['POST', '/plugins/sample/update', { version: '9.9.9', approval }, 404, 'UNKNOWN_VERSION'],
      ['POST', '/plugins/sample/update', { version: '1.0.0', approval }, 422, 'DIGEST_MISMATCH'],
      ['POST', '/plugins/sample/update', { version: '2.0.0' }, 400, 'BAD_REQUEST'],
      [
        'POST',
        '/plugins/sample/update',
        { version: '2.0.0', approval: { ...approval, trusted: false } },
        400,
        'BAD_REQUEST',
      ],
    ] as const) {
      const response = await send(method, path, body);
      expect([response.statusCode, codeOf(response)], `${method} ${path}`).toEqual([status, code]);
    }
    expect(await state()).toEqual(before);
  });

  it('that arrive at once are made one after the other', async () => {
    const { install, send, state } = await start();
    await install(pluginArchive());
    await install(pluginArchive({ version: '2.0.0' }));
    const plugin = only(await state());
    const update = (version: string) =>
      send('POST', '/plugins/sample/update', { version, approval: approvalOf(plugin, version) });
    const responses = await Promise.all([
      update('2.0.0'),
      send('POST', '/plugins/sample/enable'),
      update('1.0.0'),
      send('POST', '/plugins/sample/disable'),
      update('2.0.0'),
      send('POST', '/plugins/sample/enable'),
    ]);
    // Each saw a complete state, and none was lost: the last one is what everybody sees now.
    expect(responses.map(({ statusCode }) => statusCode)).toEqual(Array(6).fill(200));
    expect(responses.map((response) => response.json<unknown>())).toContainEqual(await state());
  });

  it('that contradict each other are not both made', async () => {
    const { install, send, state } = await start();
    await install(pluginArchive());
    await install(pluginArchive({ version: '2.0.0' }));
    const plugin = only(await state());
    const [updated, removed] = await Promise.all([
      send('POST', '/plugins/sample/update', {
        version: '2.0.0',
        approval: approvalOf(plugin, '2.0.0'),
      }),
      send('DELETE', '/plugins/sample/versions/2.0.0'),
    ]);
    expect([
      [200, 409],
      [404, 200],
    ]).toContainEqual([updated.statusCode, removed.statusCode]);
  });

  it('of the same plugin cannot both remove it', async () => {
    const { install, send } = await start();
    await install(pluginArchive());
    const responses = await Promise.all([
      send('DELETE', '/plugins/sample'),
      send('DELETE', '/plugins/sample'),
    ]);
    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 404]);
  });

  it('have to wait while too many packages are fetched', async () => {
    publishNpm(network, pluginArchive());
    const { send } = await start(online());
    let waiting = 0;
    const stalled = new Promise<void>((resolve) => {
      network.routes.set(NPM_TARBALL_ROUTE, () => {
        if ((waiting += 1) === 2) resolve();
      });
    });
    const preview = () => send('POST', '/plugin-previews', { source: npmSelection });
    const pending = [preview(), preview()];
    await stalled;
    const refused = await preview();
    expect([refused.statusCode, codeOf(refused)]).toEqual([503, 'ACQUISITION_BUSY']);
    expect(refused.headers['retry-after']).toBe('5');
    // Stopping ends them, and does not wait for the source.
    await harness.reset();
    expect((await Promise.all(pending)).map(codeOf)).toEqual(['CANCELLED', 'CANCELLED']);
  });
});

describe('if the configuration lists the plugins', () => {
  it('shows that, and refuses every change', async () => {
    const { send, upload, state } = await start({ env: { TRICKSTARR_PLUGIN_MODE: 'manual' } });
    expect(await state()).toEqual({
      mode: 'manual',
      restartRequired: false,
      plugins: [],
      removed: [],
    });
    for (const response of [
      await send('GET', '/plugins/sample'),
      await send('POST', '/plugin-previews', { source: npmSelection }),
      await send('POST', '/plugins/sample/enable'),
      await send('DELETE', '/plugins/sample'),
      await upload('/plugin-previews/upload', pluginArchive()),
    ]) {
      expect([response.statusCode, codeOf(response)]).toEqual([409, 'PLUGINS_NOT_MANAGED']);
    }
  });
});

describe('the log', () => {
  it('names each change, and nothing that a client could write into it', async () => {
    const { install, send, logs } = await start();
    await install(pluginArchive());
    await send('POST', '/plugins/sample/enable');
    await send('POST', '/plugins/Free%0Atext/enable');
    await send('GET', '/plugins');
    const audit = logs.lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(({ msg }) => msg === 'administrative operation')
      .map(({ operation, access, pluginId, statusCode }) => [
        operation,
        access,
        pluginId,
        statusCode,
      ]);
    expect(audit).toEqual([
      ['previewUploadedPlugin', 'password', undefined, 200],
      ['installUploadedPlugin', 'password', undefined, 200],
      ['enablePlugin', 'password', 'sample', 200],
      ['enablePlugin', 'password', undefined, 404],
    ]);
    for (const text of ['Free', PASSWORD, API_KEY]) expect(logs.text()).not.toContain(text);
  });
});
