/** Managed mode: a plugin's whole life over the administrative API, and what the store refuses. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlugin } from '../plugins.mjs';
import { docker, sha256 } from '../world.mjs';

const gzip = { 'content-type': 'application/gzip' };
const MARK = 'acceptance-plugin-code-ran';

/** An archive whose entries are not what they should be. `arguments_` go to tar, after the usual ones. */
function archiveOf(prepare, arguments_) {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-archive-'));
  try {
    prepare(directory);
    return execFileSync('tar', ['-czPf', '-', '-C', directory, ...arguments_], {
      maxBuffer: 2 ** 28,
    });
  } finally {
    rmSync(directory, { recursive: true });
  }
}

export default async function plugins({ world, check, project }) {
  const providers = { paper: {}, other: {} };
  const managed = { settings: { providers }, environment: { TRICKSTARR_PLUGIN_MODE: 'managed' } };
  const safe = {
    ...managed,
    environment: { ...managed.environment, TRICKSTARR_SAFE_MODE: 'true' },
  };
  const one = buildPlugin(project, { id: 'paper', version: '1.0.0' });
  const two = buildPlugin(project, { id: 'paper', version: '1.1.0' });
  const changed = buildPlugin(project, { id: 'paper', version: '1.0.0' }, '\n// other bytes\n');
  const other = buildPlugin(project, { id: 'other', version: '1.0.0' });
  const broken = buildPlugin(
    project,
    { id: 'other', version: '2.0.0' },
    '\nthrow new Error("import");\n',
  );
  world.configure(managed);
  await world.start();

  const { admin } = world;
  const approved = (digest) => `?trusted=true&archiveDigest=${digest}`;
  const install = ({ archive, archiveSha256 }, digest = archiveSha256) =>
    admin('POST', `/plugin-installations/upload${approved(digest)}`, {
      headers: gzip,
      body: archive,
    });
  const good = async (answer) => {
    const { status, json, text } = await answer;
    assert.ok(status < 300, `${status} ${text}`);
    return json;
  };
  const bad = async (answer, code) => {
    const { status, json } = await answer;
    assert.ok(status >= 400);
    if (code !== undefined) assert.equal(json.error.code, code);
    return json.error.code;
  };
  const stateOf = async (id) => (await admin('GET', `/plugins/${id}`)).json;
  /** A place in the log. Another container has another log, all of which comes later. */
  const mark = () => ({ container: world.container(), length: world.logs().length });
  const ran = ({ container, length } = { length: 0 }) =>
    world
      .logs()
      .slice(container === world.container() ? length : 0)
      .split(MARK).length - 1;
  const restart = async () => {
    const from = mark();
    await world.stop();
    await world.start();
    return ran(from);
  };
  const search = async (title = 'paper', more = {}) => world.search(title, more);

  await check('starts empty, and shows a package without keeping or running it', async () => {
    const preview = await good(
      admin('POST', '/plugin-previews/upload', { headers: gzip, body: one.archive }),
    );
    assert.equal(preview.plugin.artifactSha256, one.artifactSha256);
    assert.deepEqual(preview.plugin.transports, ['http', 'browser']);
    assert.equal(preview.publisher.identity, 'unverified');
    assert.deepEqual((await good(admin('GET', '/plugins'))).plugins, []);
    assert.equal(ran(), 0);
  });
  await check('installs only what was approved by its digest', async () => {
    await bad(install(one, other.archiveSha256), 'DIGEST_MISMATCH');
    const untrusted = `/plugin-installations/upload?archiveDigest=${one.archiveSha256}`;
    await bad(admin('POST', untrusted, { headers: gzip, body: one.archive }));
    await bad(
      admin('POST', `/plugins/paper/enable`, { headers: { 'x-trickstarr-csrf': '' } }),
      'FORBIDDEN',
    );
    const { state } = await good(install(one));
    assert.equal(state.plugins[0].state, 'disabled');
  });
  await check(
    'refuses archives with traversal, links, too much content or a foreign layout',
    async () => {
      const files = (directory) => {
        writeFileSync(join(directory, 'manifest.json'), other.manifest);
        writeFileSync(join(directory, 'plugin.mjs'), other.artifact);
      };
      const names = ['manifest.json', 'plugin.mjs'];
      const archives = {
        traversal: archiveOf(files, [...names, '--transform', 's#^plugin.mjs#../../plugin.mjs#']),
        absolute: archiveOf(files, [...names, '--transform', 's#^plugin.mjs#/data/plugin.mjs#']),
        link: archiveOf((directory) => {
          files(directory);
          rmSync(join(directory, 'plugin.mjs'));
          symlinkSync('/etc/passwd', join(directory, 'plugin.mjs'));
        }, names),
        bomb: archiveOf(
          (directory) => {
            files(directory);
            writeFileSync(join(directory, 'zeros'), Buffer.alloc(200 * 1024 * 1024));
          },
          [...names, 'zeros'],
        ),
        many: archiveOf(
          (directory) => {
            files(directory);
            mkdirSync(join(directory, 'many'));
            for (let n = 0; n < 2000; n += 1) writeFileSync(join(directory, 'many', `${n}`), '');
          },
          [...names, 'many'],
        ),
        empty: archiveOf((directory) => writeFileSync(join(directory, 'readme'), 'x'), ['readme']),
        noise: Buffer.from('not an archive'),
      };
      const codes = {};
      for (const [name, archive] of Object.entries(archives)) {
        codes[name] = await bad(install({ archive, archiveSha256: sha256(archive) }));
      }
      assert.deepEqual(
        (await good(admin('GET', '/plugins'))).plugins.map(({ id }) => id),
        ['paper'],
      );
      assert.equal(
        world.inside([
          'sh',
          '-c',
          'find / -name "plugin.mjs" -newer /proc/1 -not -path "/proc/*" 2>/dev/null | grep -v ^/data/plugins/ || true',
        ]).stdout,
        '',
      );
      return codes;
    },
  );

  let release;
  let cursor;
  await check('enabling takes effect at the next start, and not before', async () => {
    const state = await good(admin('POST', '/plugins/paper/enable'));
    assert.equal(state.restartRequired, true);
    assert.equal(ran(), 0);
    assert.equal(await restart(), 1);
    assert.equal((await stateOf('paper')).state, 'active');
    const { json } = await search();
    [release] = json.items;
    cursor = json.nextCursor;
    assert.equal((await world.resolve(release.id)).status, 200);
  });
  await check('another content under the same version is refused', async () => {
    await bad(install(changed), 'VERSION_CONFLICT');
  });
  await check(
    'an update makes IDs and cursors of the old version useless, but keeps GUIDs',
    async () => {
      await good(install(two));
      const { versions } = await stateOf('paper');
      const { manifestSha256, artifactSha256 } = versions.find(
        ({ version }) => version === '1.1.0',
      );
      const update = (digests) =>
        admin('POST', '/plugins/paper/update', {
          json: { version: '1.1.0', approval: { trusted: true, ...digests } },
        });
      await bad(update({ manifestSha256, artifactSha256: one.artifactSha256 }), 'DIGEST_MISMATCH');
      await good(update({ manifestSha256, artifactSha256 }));
      assert.equal((await stateOf('paper')).state, 'version-pending');
      assert.equal((await world.resolve(release.id)).status, 200, 'the old one serves until then');
      await restart();
      assert.equal((await stateOf('paper')).activeVersion, '1.1.0');
      const stale = await world.resolve(release.id);
      assert.equal(stale.status, 410, stale.text);
      const page = await search('paper', { cursor });
      assert.equal(page.status, 400, page.text);
      const guids = (await search()).json.items.map(({ guid }) => guid);
      assert.ok(guids.includes(release.guid));
      return { id: stale.json.error.code, cursor: page.json.error.code };
    },
  );
  await check('a rollback brings the old version and its IDs back', async () => {
    await bad(admin('POST', '/plugins/paper/rollback', { json: { version: '9.9.9' } }));
    await good(admin('POST', '/plugins/paper/rollback', { json: { version: '1.0.0' } }));
    await restart();
    assert.equal((await stateOf('paper')).activeVersion, '1.0.0');
    assert.equal((await world.resolve(release.id)).status, 200);
  });
  await check('disabling works at once', async () => {
    const before = (await search()).json.items.length;
    await good(admin('POST', '/plugins/paper/disable'));
    const { json } = await search('paper after disabling');
    assert.equal(before, 20);
    assert.equal(json.items.length, 0);
    assert.equal(json.partial, true);
    assert.equal(await restart(), 0, 'its code ran again');
  });
  await check(
    'the same version with other content, after a removal, is another plugin',
    async () => {
      await good(admin('DELETE', '/plugins/paper'));
      await restart();
      await good(install(changed));
      await good(admin('POST', '/plugins/paper/enable'));
      await restart();
      const answer = await world.resolve(release.id);
      assert.equal(answer.status, 410, answer.text);
      assert.equal((await search('paper', { cursor })).status, 400);
    },
  );

  await check(
    'a changed file in the store is found at the start, and none of its code runs',
    async () => {
      const from = mark();
      world.inside([
        'sh',
        '-c',
        'f=$(find /data/plugins -name plugin.mjs | head -1); chmod u+w "$f" "$(dirname "$f")"; echo "console.log(\'tampered\')" >> "$f"',
      ]);
      await world.stop();
      const { code, output } = await world.startFailing();
      assert.notEqual(code, 0);
      assert.match(output, /ARTIFACT_INVALID|DIGEST|PLUGINS_INVALID/);
      assert.doesNotMatch(output, new RegExp(`${MARK}|^tampered`, 'm'));
      assert.equal(ran(from), 0);
      return { reason: /ARTIFACT_INVALID|PLUGINS_INVALID/.exec(output)?.[0] };
    },
  );
  await check(
    'installing the approved archive again repairs it, in safe mode as well',
    async () => {
      world.configure(safe);
      await world.start();
      const from = mark();
      await good(install(changed));
      assert.equal(ran(from), 0);
      world.configure(managed);
      await world.stop();
      await world.start();
      assert.equal((await search()).json.items.length, 20);
    },
  );

  let backup;
  await check(
    'a plugin that fails on import keeps the server from starting, and safe mode helps',
    async () => {
      await good(install(other));
      await good(admin('POST', '/plugins/other/enable'));
      await restart();
      await good(install(broken));
      const { versions } = await stateOf('other');
      const { manifestSha256, artifactSha256 } = versions.find(
        ({ version }) => version === '2.0.0',
      );
      const approval = { trusted: true, manifestSha256, artifactSha256 };
      await good(admin('POST', '/plugins/other/update', { json: { version: '2.0.0', approval } }));
      await world.stop();
      const { code } = await world.startFailing();
      assert.notEqual(code, 0);

      world.configure(safe);
      const from = mark();
      const startupMs = await world.start();
      assert.equal(ran(from), 0, 'safe mode ran the code of a plugin');
      for (const path of ['/healthz', '/readyz'])
        assert.equal((await world.request(path)).status, 200);
      const { json } = await world.request('/api/v1/providers', { headers: world.key() });
      assert.deepEqual(json.providers, []);
      assert.ok((await search()).status >= 400);
      assert.ok((await world.resolve(release.id)).status >= 400);
      const preflight = await good(admin('GET', '/plugins/maintenance/preflight'));
      assert.ok(preflight);
      backup = await admin('GET', '/plugins/maintenance/backup');
      assert.equal(backup.status, 200);
      await good(admin('POST', '/plugins/other/rollback', { json: { version: '1.0.0' } }));
      assert.equal(ran(from), 0, 'an operation in safe mode ran the code of a plugin');
      world.configure(managed);
      await world.stop();
      await world.start();
      assert.equal((await stateOf('other')).activeVersion, '1.0.0');
      return { startupMs: Math.round(startupMs) };
    },
  );

  await check(
    'a backup restores the plugins into an empty volume, and nothing but plugins',
    async () => {
      for (const secret of Object.values(world.secrets)) {
        assert.equal(backup.bytes.includes(secret), false);
      }
      await world.stop();
      world.wipe();
      world.configure(safe);
      await world.start();
      assert.deepEqual((await good(admin('GET', '/plugins'))).plugins, []);
      const octets = { 'content-type': 'application/octet-stream' };
      const restore = (body, query = '?trusted=true') =>
        admin('POST', `/plugins/maintenance/restore${query}`, { headers: octets, body });
      await bad(restore(backup.bytes, ''));
      const damaged = Buffer.from(backup.bytes);
      damaged[Math.floor(damaged.length / 2)] ^= 1;
      const code = await bad(restore(damaged));
      assert.deepEqual((await good(admin('GET', '/plugins'))).plugins, []);
      const restored = await restore(backup.bytes);
      assert.ok(restored.status < 300, restored.text);
      await good(admin('POST', '/plugins/other/rollback', { json: { version: '1.0.0' } }));
      world.configure(managed);
      await world.stop();
      await world.start();
      const { json } = await search();
      assert.equal(json.partial, false);
      assert.equal(json.providers.length, 2);
      return { bytes: backup.bytes.length, damaged: code };
    },
  );
  await check('the lockfile migrates to schema 2, keeps the old one, and still works', async () => {
    const lockfile = () => JSON.parse(world.inside(['cat', '/data/plugins.lock.json']).stdout);
    const before = lockfile();
    world.configure(safe);
    await world.stop();
    await world.start();
    await good(admin('POST', '/plugins/maintenance/migrate'));
    const kept = world.inside(['cat', '/data/plugins/recovery/plugins.lock.json']).stdout;
    assert.deepEqual(JSON.parse(kept), before);
    const versions = [before, lockfile()].map((file) => file.schemaVersion);
    assert.notEqual(versions[0], versions[1]);
    world.configure(managed);
    await world.stop();
    await world.start();
    assert.equal((await search('paper after migration')).json.partial, false);
    return { versions };
  });
  await check(
    'a kill at any step of an installation leaves the state before or after it',
    async () => {
      // Each condition becomes true at another step, and then the server is killed at once.
      const steps = {
        staged: () => 'set -- /data/plugins/staging/*; [ -e "$1" ]',
        promoted: (version) => `[ -e /data/plugins/artifacts/paper/${version} ]`,
        committed: (version) => `grep -q '"${version}"' /data/plugins.lock.json`,
      };
      const outcomes = {};
      for (const [step, condition] of Object.entries(steps)) {
        outcomes[step] = [];
        for (let n = 0; n < 4; n += 1) {
          const version = `3.${Object.keys(outcomes).length}.${n}`;
          const next = buildPlugin(project, { id: 'paper', version });
          const wait = `echo ready; until ${condition(version)}; do :; done; kill -9 $(cat /proc/1/task/1/children)`;
          // The step can be over between two looks at it. Then nothing is killed, and this says so.
          const limited = ['timeout', '10', 'sh', '-c', wait];
          const killer = spawn('docker', ['exec', world.container(), ...limited]);
          const killed = once(killer, 'close');
          await once(killer.stdout, 'data');
          const path = `/plugin-installations/upload${approved(next.archiveSha256)}`;
          const options = { headers: gzip, body: next.archive, timeoutMs: 5000 };
          const answer = await admin('POST', path, options).catch(() => undefined);
          const [code] = await killed;
          if (code === 124) {
            outcomes[step].push('missed');
            await good(admin('DELETE', `/plugins/paper/versions/${version}`));
            continue;
          }
          // The command above can end before Docker knows that the container has.
          docker(['wait', world.container()]);
          await world.start();
          const { versions } = await stateOf('paper');
          const isThere = versions.some((one) => one.version === version);
          assert.ok(isThere || !(answer?.status < 300), 'a confirmed installation is lost');
          outcomes[step].push(isThere ? 'after' : 'before');
          assert.equal((await search(`paper after ${version}`)).json.partial, false);
          await good(install(next));
          await good(admin('DELETE', `/plugins/paper/versions/${version}`));
          const left = world.inside(['find', '/data/plugins/staging', '-mindepth', '1']).stdout;
          assert.equal(left, '');
        }
      }
      assert.ok(outcomes.staged.includes('before'), 'never killed before the commit');
      assert.ok(outcomes.committed.includes('after'), 'never killed after the commit');
      assert.equal(outcomes.committed.includes('before'), false);
      return outcomes;
    },
  );
  await check('a lockfile of a later version is refused, and left as it is', async () => {
    const file = '/data/plugins.lock.json';
    const read = () => world.inside(['cat', file]).stdout;
    const before = read();
    const later = JSON.stringify({ ...JSON.parse(before), schemaVersion: 99 });
    const write = (text) =>
      world.inside(['sh', '-c', `chmod u+w ${file}; printf %s "$0" > ${file}`, text]);
    write(later);
    await world.stop();
    const { code, output } = await world.startFailing();
    assert.notEqual(code, 0);
    assert.match(output, /LOCKFILE_UNSUPPORTED/);
    world.configure(safe);
    await world.start();
    assert.equal(read(), later);
    write(before);
    world.configure(managed);
    await world.stop();
    await world.start();
    assert.equal((await search('paper after a later version')).json.partial, false);
  });
  await check('manages plugins without leaving a secret or path in answers', async () => {
    const { text } = await admin('POST', '/plugins/other/disable');
    assert.doesNotMatch(text, /\/data|\/app|plugin\.mjs/);
    assert.match(world.logs(), /administrative operation/);
    for (const secret of Object.values(world.secrets))
      assert.equal(world.logs().includes(secret), false);
  });
}
