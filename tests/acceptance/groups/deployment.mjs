/** A fresh deployment without Redis, and what survives a restart, a crash and a shutdown with open connections. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildPlugin } from '../plugins.mjs';
import { docker } from '../world.mjs';

/** The info hash of a file that `source.mjs` has made: the digest of what follows `4:info`. */
function infoHashOf(bytes) {
  const start = bytes.indexOf('4:info') + 6;
  return createHash('sha1')
    .update(bytes.subarray(start, bytes.length - 1))
    .digest('hex');
}

export default async function deployment({ world, check, project }) {
  const plugins = ['paper', 'glass'].map((id) => buildPlugin(project, { id }));
  world.configure({
    settings: world.manual(
      plugins,
      { logging: { level: 'error' } },
      { glass: { transport: 'browser' } },
    ),
  });
  let first;
  let release;

  await check('starts without Redis, internet or any other service', async () => {
    const startupMs = await world.start();
    const { HostConfig: host, NetworkSettings: networks } = world.inspect();
    assert.deepEqual(
      [host.ReadonlyRootfs, host.Memory, host.NanoCpus, host.PidsLimit, host.Privileged],
      [true, 2 ** 31, 2e9, 512, false],
    );
    assert.equal(Object.keys(networks.Networks).length, 3);
    assert.doesNotMatch(world.logs(), /redis/i);
    return { startupMs: Math.round(startupMs) };
  });
  await check('the environment wins over the file, and the file over the defaults', () => {
    // The file says `error`, compose.yaml says `info`.
    assert.match(world.logs(), /"level":"info"/);
  });
  await check('searches a real TLS source over HTTP', async () => {
    first = (await world.search('paper', { providers: ['paper'] })).json;
    assert.equal(first.items.length, 20);
    assert.equal(first.partial, false);
    assert.ok(first.nextCursor);
  });
  await check('searches a page that needs Chromium', async () => {
    const { json } = await world.search('paper', { providers: ['glass'] });
    assert.equal(json.partial, false, JSON.stringify(json.providers));
    assert.equal(json.items.length, 20);
    const seen = await world.seen.source();
    assert.ok(seen.some(({ path }) => path === '/browse'));
  });
  await check('resolves torrent metadata and verifies its info hash', async () => {
    release = first.items.find(({ metadata }) => metadata.name.endsWith('film-1'));
    const { status, json } = await world.resolve(release.id);
    assert.equal(status, 200, JSON.stringify(json));
    const bytes = Buffer.from(json.artifact.contentBase64, 'base64');
    assert.equal(json.identity.status, 'verified');
    assert.equal(json.identity.infoHash, infoHashOf(bytes));
  });
  await check('resolves a magnet link', async () => {
    const magnet = first.items.find(({ metadata }) => metadata.name.endsWith('film-5'));
    const { json } = await world.resolve(magnet.id);
    assert.equal(json.artifact.type, 'magnet');
    assert.match(json.artifact.uri, new RegExp(`urn:btih:${magnet.infoHash}`));
  });
  await check('a failing source changes neither liveness nor readiness', async () => {
    const { json } = await world.search('broken', { providers: ['paper'] });
    assert.equal(json.partial, true);
    assert.equal(json.providers[0].error.code, 'UNAVAILABLE');
    for (const path of ['/healthz', '/readyz'])
      assert.equal((await world.request(path)).status, 200);
  });

  await check('after a restart, IDs, cursors and GUIDs are still good', async () => {
    const shutdownMs = await world.stop();
    const startupMs = await world.start();
    assert.equal((await world.resolve(release.id)).status, 200);
    const second = await world.search('paper', { providers: ['paper'], cursor: first.nextCursor });
    assert.equal(second.status, 200, second.text);
    const again = (await world.search('paper', { providers: ['paper'] })).json;
    const guids = ({ items }) => items.map(({ guid }) => guid).sort();
    assert.deepEqual(guids(again), guids(first));
    assert.equal(
      guids(second.json).some((guid) => guids(first).includes(guid)),
      false,
    );
    return { shutdownMs: Math.round(shutdownMs), startupMs: Math.round(startupMs) };
  });
  await check('follows cursors to the end, and returns no release twice', async () => {
    const guids = [];
    let cursor;
    let pages = 0;
    do {
      const { json } = await world.search('paper', { providers: ['paper'], cursor });
      guids.push(...json.items.map(({ guid }) => guid));
      cursor = json.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined && pages < 20);
    assert.equal(cursor, undefined, 'the pages do not end');
    assert.equal(guids.length, 100);
    assert.equal(new Set(guids).size, 100);
    return { pages };
  });
  await check('starts again after it was killed', async () => {
    docker(['kill', world.container()]);
    await world.start();
    assert.equal((await world.resolve(release.id)).status, 200);
  });

  await check('stops with all kinds of open connections, and finishes what it can', async () => {
    const { server } = world.at;
    const unused = Array.from({ length: 5 }, () => connect(8080, server));
    const half = connect(8080, server);
    half.write('POST /api/v1/search HTTP/1.1\r\nHost: x\r\nX-API-Key: ');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 5 });
    await Promise.all(Array.from({ length: 5 }, () => world.request('/healthz', { agent })));
    for (const socket of [...unused, half]) socket.on('error', () => undefined);
    const slow = world.search('slow', { providers: ['paper'] });
    const hanging = world.search('hang', { providers: ['glass'] }).catch((error) => error);
    await sleep(700);
    const shutdownMs = await world.stop();
    const { status, json } = await slow;
    assert.equal(status, 200);
    assert.equal(json.items.length, 20, 'the running search was not finished');
    const ended = await hanging;
    agent.destroy();
    for (const socket of [...unused, half]) socket.destroy();
    assert.ok(shutdownMs < 10_000, `it took ${shutdownMs} ms`);
    return {
      shutdownMs: Math.round(shutdownMs),
      hanging: ended.status ?? ended.code,
    };
  });
  await check('writes no credential to the log', () => {
    const log = world.logs();
    for (const secret of Object.values(world.secrets)) assert.equal(log.includes(secret), false);
  });
}
