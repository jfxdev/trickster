/** Declarative mode: the configuration file decides, the store follows, and nothing is fetched twice. */
import assert from 'node:assert/strict';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPlugin } from '../plugins.mjs';

export default async function declarative({ world, check, project }) {
  const bundles = join(world.directory, 'bundles');
  const publish = (plugin) => {
    const path = `${plugin.id}-${plugin.version}.tgz`;
    writeFileSync(join(bundles, path), plugin.archive);
    const { id, version, manifestSha256, artifactSha256, archiveSha256: archiveDigest } = plugin;
    const pins = { manifestSha256, artifactSha256, archiveDigest };
    return { id, version, enabled: true, trusted: true, ...pins, source: { type: 'local', path } };
  };
  const [one, two] = ['1.0.0', '1.1.0'].map((version) =>
    publish(buildPlugin(project, { id: 'paper', version })),
  );
  const declare = (...desired) =>
    world.configure({
      settings: {
        plugins: { mode: 'declarative', bundleDirectory: '/bundles', desired },
        providers: { paper: {} },
      },
    });
  const paper = async () => (await world.admin('GET', '/plugins')).json;
  const activeVersion = async () => (await paper()).plugins[0]?.activeVersion;

  await check(
    'a first declaration that cannot be fetched keeps the server from starting',
    async () => {
      declare({ ...one, archiveDigest: '0'.repeat(64) });
      const { code, output } = await world.startFailing();
      assert.notEqual(code, 0);
      assert.doesNotMatch(output, /acceptance-plugin-code-ran/);
    },
  );
  await check('installs and runs what is declared, without any request', async () => {
    declare(one);
    await world.start();
    assert.equal(await activeVersion(), '1.0.0');
    assert.equal((await world.search('paper')).json.items.length, 20);
  });
  await check('refuses every change from outside of the file', async () => {
    const requests = [
      ['POST', '/plugins/paper/disable'],
      ['POST', '/plugins/paper/enable'],
      ['DELETE', '/plugins/paper'],
      ['POST', '/plugins/paper/rollback', { json: { version: '1.0.0' } }],
    ];
    for (const [method, path, options] of requests) {
      const { status, json } = await world.admin(method, path, options);
      assert.deepEqual([status, json.error.code], [409, 'PLUGINS_DECLARATIVE'], path);
    }
  });
  await check('an update is a change of the pins and a restart', async () => {
    declare(two);
    await world.stop();
    await world.start();
    assert.equal(await activeVersion(), '1.1.0');
  });
  await check('starts and rolls back offline, without the archives', async () => {
    rmSync(join(bundles, one.source.path));
    rmSync(join(bundles, two.source.path));
    await world.stop();
    await world.start();
    assert.equal(await activeVersion(), '1.1.0');
    declare(one);
    await world.stop();
    await world.start();
    assert.equal(await activeVersion(), '1.0.0');
  });
  await check(
    'a declaration that cannot be fetched leaves what ran before, and says so',
    async () => {
      const missing = { ...one, version: '3.0.0', artifactSha256: '1'.repeat(64) };
      declare(missing);
      await world.stop();
      await world.start();
      const state = await paper();
      assert.equal(state.plugins[0].activeVersion, '1.0.0');
      assert.ok(state.reconciliationError);
      assert.equal((await world.search('paper')).json.items.length, 20);
      return { reconciliationError: state.reconciliationError };
    },
  );
  await check('a link among the bundles is not followed', async () => {
    const next = publish(buildPlugin(project, { id: 'paper', version: '1.2.0' }));
    // The link leads to exactly the declared archive, so nothing but the link can be the reason.
    const archive = readFileSync(join(bundles, next.source.path));
    const outside = '/data/outside.tgz';
    world.inside(['sh', '-c', `base64 -d > ${outside}`], { input: archive.toString('base64') });
    assert.equal(world.inside(['sha256sum', outside]).stdout.split(' ')[0], next.archiveDigest);
    rmSync(join(bundles, next.source.path));
    symlinkSync(outside, join(bundles, next.source.path));
    declare(next);
    await world.stop();
    await world.start();
    const state = await paper();
    assert.equal(state.plugins[0].activeVersion, '1.0.0');
    assert.equal(state.reconciliationError, 'SOURCE_UNAVAILABLE');
    world.inside(['rm', outside]);
  });
  await check('a disabled entry stays installed but its code does not run', async () => {
    declare({ ...one, enabled: false });
    await world.stop();
    const from = world.logs().length;
    await world.start();
    assert.doesNotMatch(world.logs().slice(from), /acceptance-plugin-code-ran/);
    const [plugin] = (await paper()).plugins;
    assert.deepEqual([plugin.id, plugin.state], ['paper', 'disabled']);
  });
  await check('an empty declaration removes everything', async () => {
    declare();
    await world.stop();
    await world.start();
    assert.deepEqual((await paper()).plugins, []);
  });
  await check('a store of one mode is refused by the other', async () => {
    world.configure({ settings: {}, environment: { TRICKSTARR_PLUGIN_MODE: 'managed' } });
    await world.stop();
    const { code, output } = await world.startFailing();
    assert.notEqual(code, 0);
    assert.match(output, /LOCKFILE_UNSUPPORTED/);
  });
}
