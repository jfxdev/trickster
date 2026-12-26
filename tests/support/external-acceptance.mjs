/**
 * The life of an external provider in the server, from its files to a verified artifact, over a restart
 * and an update. `external-acceptance.test.ts` runs it against the sources, and `pnpm test:pack` against
 * the built server, with a plugin that was built outside the workspace against the packed SDK.
 *
 * The server and its plugin loading are real. Only the network is replaced, by fixtures.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FIXTURES = new URL('../external-consumer/fixtures/', import.meta.url);
const fixture = (name) => readFileSync(new URL(name, FIXTURES));
const sha256 = (content) => createHash('sha256').update(content).digest('hex');

const ENV = {
  TRICKSTARR_PASSWORD: 'correct horse battery staple',
  TRICKSTARR_API_KEY: '0f9d2b7c4e1a8c6f5b3d9a2e7c4f1b8d',
  TRICKSTARR_LOG_LEVEL: 'debug',
};
const TORRENT = fixture('reel.torrent');
/** What libtorrent says about it. A hybrid, so both are right. */
const V1 = 'd015a66fe34dc88ae222823531d4e47721f93210';
const V2 = '9907d9d133d58d4ebca0f2287f7966ec01193ceb31a1f24ba20c096ed6d0d7c5';

const page1 = JSON.parse(fixture('search-page1.json').toString());
const page2 = JSON.parse(fixture('search-page2.json').toString());
/** The same torrent at another source, which goes by its version 1 hash. */
const MIRRORED = { slug: 'mirror-7', title: 'The Paper Lighthouse', hash: V1, seeders: 1 };

const search = (body, page = '1') => ({
  path: '/search',
  query: { q: 'The Paper Lighthouse', page },
  body: JSON.stringify(body),
});
const items = (list) =>
  list.flatMap((item) => [
    { path: `/items/${item.slug}.json`, body: JSON.stringify(item) },
    { path: `/items/${item.slug}.torrent`, body: TORRENT },
  ]);
const ROUTES = {
  external: [search(page1), search(page2, '2'), ...items([...page1.items, ...page2.items])],
  mirror: [search({ items: [MIRRORED] }), ...items([MIRRORED])],
};

/**
 * `build` returns the two files of a plugin made from the example with these changes to its manifest.
 * `directory` must be empty.
 */
export function createWorld({ server, createFixtureScraper, build, directory }) {
  const plugins = join(directory, 'plugins');
  mkdirSync(plugins);
  let runs = 0;

  /** Installs both files read-only and returns the pin that an operator would write down. */
  async function install(path, changes) {
    const { manifest, artifact } = await build(changes);
    const target = join(plugins, path);
    mkdirSync(target, { recursive: true });
    for (const [name, content] of [
      ['manifest.json', manifest],
      ['plugin.mjs', artifact],
    ]) {
      writeFileSync(join(target, name), content, { mode: 0o444 });
    }
    return {
      id: changes.id ?? 'external',
      path,
      manifestSha256: sha256(manifest),
      artifactSha256: sha256(artifact),
    };
  }

  async function start(allow, disabled = []) {
    runs += 1;
    const config = join(directory, `trickstarr-${String(runs)}.yaml`);
    const providers = Object.fromEntries(
      allow.map(({ id }) => [id, { enabled: !disabled.includes(id) }]),
    );
    // JSON is valid YAML.
    writeFileSync(config, JSON.stringify({ version: 1, plugins: { allow }, providers }));
    let log = '';
    const application = await server.createApplication({
      env: { ...ENV, TRICKSTARR_CONFIG_FILE: config, TRICKSTARR_PLUGIN_DIR: plugins },
      scrapers: {
        create: (manifest, { signal }) =>
          createFixtureScraper({ manifest, signal, routes: ROUTES[manifest.id] }),
      },
      logDestination: { write: (line) => void (log += line) },
    });
    const { signal } = new AbortController();
    const search = (pageSize, cursor) => {
      const query = { category: 'movie', title: 'The Paper Lighthouse', year: 2021, pageSize };
      const request = { query, ...(cursor === undefined ? {} : { cursor }) };
      return application.search.search(request, { signal });
    };
    return {
      application,
      log: () => log,
      stop: () => application.stop(),
      resolve: (id) => application.resolution.resolve(id, { signal }),
      /** Follows cursors to the end and returns every page. */
      pages: async (pageSize = 25) => {
        const pages = [];
        let cursor;
        do {
          const { items: found, partial, nextCursor } = await search(pageSize, cursor);
          assert.equal(partial, false);
          assert.ok(found.length <= pageSize);
          pages.push(found);
          cursor = nextCursor;
        } while (cursor !== undefined);
        return pages;
      },
    };
  }

  return {
    install,
    start,
    plugins,
    memory: {},
    dispose: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const at = (found, ref) => {
  const item = found.find((candidate) => candidate.ref === ref);
  assert.ok(item, `${ref} was not found`);
  return item;
};
const codeOf = (outcome) => (outcome.ok ? 'ok' : outcome.error.code);
const LIGHTHOUSE = 'external:paper-lighthouse';
const MIRROR = 'mirror:mirror-7';

/** In this order. Each one builds on what the earlier ones left in `world`. */
export const STEPS = [
  [
    'both plugins are loaded from pinned files',
    async (world) => {
      world.pin = await world.install('external/1.0.0', {});
      world.mirror = await world.install('mirror', { id: 'mirror' });
      world.run = await world.start([world.pin, world.mirror]);
      const { calls } = world.run.application;
      const { signal } = new AbortController();
      for (const id of ['external', 'mirror']) {
        const health = await calls.health({ id, version: '1.0.0' }, signal);
        assert.equal(health.ok && health.value.status, 'healthy');
      }
    },
  ],
  [
    'a search ranks canonical releases of both',
    async ({ run, memory }) => {
      const found = (await run.pages())[0];
      // The best title comes first, whatever the source put on top. Every release comes once.
      assert.deepEqual(
        found.map(({ ref }) => ref),
        [LIGHTHOUSE, MIRROR, 'external:paper-lighthouse-two', 'external:harbor-of-clocks'],
      );
      const { release, provider, identity } = at(found, LIGHTHOUSE);
      const { id, ...canonical } = release;
      assert.deepEqual(provider, { id: 'external', version: '1.0.0' });
      assert.deepEqual(canonical, {
        providerId: 'external',
        category: 'movie',
        metadata: {
          name: 'The Paper Lighthouse',
          description: null,
          bio: null,
          releaseDate: null,
          attributes: { year: 2021, quality: '1080p', 'external.region': 'south' },
        },
        infoHash: V2,
        sizeBytes: null,
        seeders: 5,
        provenance: { name: 'source', infoHash: 'source', seeders: 'source' },
      });
      assert.deepEqual(identity, { status: 'declared', infoHash: V2 });
      // What clients get to see does not contain the provider's reference.
      for (const { guid, release: shown } of found) {
        assert.match(guid, /^[\w-]{43}$/);
        assert.doesNotMatch(JSON.stringify([guid, shown]), /external:|mirror:/);
      }
      assert.equal(new Set(found.map(({ guid }) => guid)).size, found.length);
      assert.ok(id.length <= 4096);
      memory.found = found;
    },
  ],
  [
    'small pages contain every release once',
    async ({ run, memory }) => {
      const pages = await run.pages(2);
      assert.deepEqual(
        pages.map(({ length }) => length),
        [2, 2],
      );
      assert.deepEqual(
        pages.flatMap((page) => page.map(({ guid }) => guid)).sort(),
        memory.found.map(({ guid }) => guid).sort(),
      );
    },
  ],
  [
    'an artifact is resolved, checked and keeps its metadata',
    async ({ run, memory }) => {
      for (const ref of [LIGHTHOUSE, MIRROR]) {
        const { guid, release } = at(memory.found, ref);
        const outcome = await run.resolve(release.id);
        assert.ok(outcome.ok, codeOf(outcome));
        const { value } = outcome;
        assert.equal(value.guid, guid);
        assert.equal(value.identity.status, 'verified');
        assert.equal(value.identity.basis, 'torrent');
        assert.deepEqual(value.identity.infoHashes, { v1: V1, v2: V2 });
        assert.equal(value.searchMetadata, 'merged');
        assert.deepEqual(value.conflicts, []);
        assert.deepEqual(value.artifact.metadata, release.metadata);
        assert.equal(value.artifact.provenance.infoHash, 'source');
        assert.deepEqual(Buffer.from(value.artifact.bytes), TORRENT);
      }
    },
  ],
  [
    'verified releases become alternatives of each other, and stay two releases',
    async ({ run, memory }) => {
      const found = (await run.pages())[0];
      assert.deepEqual(
        found.map(({ ref }) => ref),
        // The mirror lists its release first, so the merge reaches it before the other one.
        [MIRROR, 'external:paper-lighthouse-two', 'external:harbor-of-clocks'],
      );
      const [item] = found;
      const [alternative, ...others] = item.alternatives;
      assert.deepEqual(others, []);
      assert.equal(alternative.ref, LIGHTHOUSE);
      assert.equal(item.guid, at(memory.found, MIRROR).guid);
      assert.equal(alternative.guid, at(memory.found, LIGHTHOUSE).guid);
      // Each keeps what its own source says.
      assert.equal(item.release.infoHash, V1);
      assert.equal(alternative.release.infoHash, V2);
      assert.equal(codeOf(await run.resolve(alternative.release.id)), 'ok');
    },
  ],
  [
    'every call went through the admission policy, and nothing private was logged',
    async ({ run, memory }) => {
      const { counts } = run.application.counters.snapshot();
      for (const id of ['external', 'mirror']) {
        for (const operation of ['search', 'resolve', 'health']) {
          assert.ok(counts[`provider-call/${operation}/${id}/ok`] > 0, `${operation} of ${id}`);
        }
      }
      const written = run.log() + JSON.stringify(counts);
      for (const secret of [
        ...[LIGHTHOUSE, MIRROR, V1, V2, ENV.TRICKSTARR_API_KEY, ENV.TRICKSTARR_PASSWORD],
        ...memory.found.map(({ release }) => release.id),
      ]) {
        assert.equal(written.includes(secret), false);
      }
      await run.stop();
      assert.equal(codeOf(await run.resolve(memory.found[0].release.id)), 'UNAVAILABLE');
    },
  ],
  [
    'after a restart, references and GUIDs are the same, and verification starts over',
    async (world) => {
      const { memory } = world;
      const run = await world.start([world.pin, world.mirror]);
      const { guid, release } = at(memory.found, LIGHTHOUSE);
      const outcome = await run.resolve(release.id);
      assert.ok(outcome.ok, codeOf(outcome));
      assert.equal(outcome.value.guid, guid);
      // The server says that it has forgotten the search. This provider repeats what it knows.
      assert.equal(outcome.value.searchMetadata, 'unavailable');
      assert.deepEqual(outcome.value.artifact.metadata, release.metadata);
      const found = (await run.pages())[0];
      assert.deepEqual(
        found.map(({ guid: one }) => one),
        memory.found.map(({ guid: one }) => one),
      );
      assert.deepEqual(
        [LIGHTHOUSE, MIRROR].map((ref) => at(found, ref).identity.status),
        ['verified', 'declared'],
      );
      await run.stop();
    },
  ],
  [
    'a disabled plugin is neither searched nor asked to resolve',
    async (world) => {
      const { memory } = world;
      const run = await world.start([world.pin, world.mirror], ['external']);
      const { release } = at(memory.found, LIGHTHOUSE);
      assert.equal(codeOf(await run.resolve(release.id)), 'PROVIDER_DISABLED');
      assert.deepEqual(
        (await run.pages())[0].map(({ ref }) => ref),
        [MIRROR],
      );
      assert.equal(
        run.application.sources().find(({ providerId }) => providerId === 'external')?.health,
        'disabled',
      );
      await run.stop();
    },
  ],
  [
    'an update keeps the GUIDs and ends the references of the former version',
    async (world) => {
      const { memory } = world;
      const updated = await world.install('external/1.1.0', { version: '1.1.0' });
      const run = await world.start([updated, world.mirror]);
      const before = at(memory.found, LIGHTHOUSE);
      assert.equal(codeOf(await run.resolve(before.release.id)), 'VERSION_MISMATCH');
      const after = at((await run.pages())[0], LIGHTHOUSE);
      assert.deepEqual(after.provider, { id: 'external', version: '1.1.0' });
      assert.equal(after.guid, before.guid);
      assert.equal(codeOf(await run.resolve(after.release.id)), 'ok');
      // The mirror was not touched.
      assert.equal(codeOf(await run.resolve(at(memory.found, MIRROR).release.id)), 'ok');
      await run.stop();

      // Back to the former version, whose references have not expired.
      const back = await world.start([world.pin]);
      assert.equal(codeOf(await back.resolve(before.release.id)), 'ok');
      assert.equal(
        codeOf(await back.resolve(at(memory.found, MIRROR).release.id)),
        'UNKNOWN_PROVIDER',
      );
      await back.stop();
    },
  ],
  [
    'a plugin for another SDK is refused before it runs',
    async (world) => {
      const incompatible = await world.install('future', { id: 'future', sdk: '^9.0.0' });
      await assert.rejects(world.start([incompatible]), (error) => {
        assert.equal(error.code, 'PROVIDERS_INVALID');
        assert.match(error.issues.join('\n'), /sdk/i);
        return true;
      });
    },
  ],
  [
    'a plugin that has been tampered with stops the server',
    async (world) => {
      const file = join(world.plugins, 'external/1.0.0/plugin.mjs');
      chmodSync(file, 0o644);
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n// one more line\n`);
      await assert.rejects(world.start([world.pin, world.mirror]), (error) => {
        assert.equal(error.code, 'PLUGINS_INVALID');
        assert.match(error.issues.join('\n'), /DIGEST_MISMATCH/);
        return true;
      });
    },
  ],
];
