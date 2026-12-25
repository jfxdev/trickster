/**
 * Measures what resolution does on the event loop, with synthetic input that is the same in every run:
 * typical artifacts, and the worst that the limits allow. While one of these runs, the server does
 * nothing else. Run `pnpm build` first. Not a CI gate: timings depend on the machine.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readMagnet } from '../apps/server/dist/application/artifacts/magnet.js';
import { inspectTorrent } from '../apps/server/dist/application/artifacts/torrent.js';
import { createReleaseGuid } from '../apps/server/dist/application/identity/release-guid.js';
import { createIdentityLedger } from '../apps/server/dist/application/identity/verified-identities.js';
import { createReferenceCodec } from '../apps/server/dist/application/resolution/reference.js';
import { contentHasher } from '../apps/server/dist/infrastructure/content-hasher.js';
import { createTokenSealer } from '../apps/server/dist/infrastructure/token-sealer.js';

const RUNS = 25;
const WARM_UP = 5;
const MIB = 1024 * 1024;
const MAX_BYTES = 5 * MIB; // The limit of the SDK for torrent metadata.
const BLOCK = 16 * 1024;
const PIECE = 256 * 1024;

function encode(value) {
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (typeof value === 'string') return encode(Buffer.from(value, 'latin1'));
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (Array.isArray(value)) {
    return Buffer.concat([Buffer.from('l'), ...value.map(encode), Buffer.from('e')]);
  }
  const fields = Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1));
  const inside = fields.flatMap(([key, item]) => [encode(key), encode(item)]);
  return Buffer.concat([Buffer.from('d'), ...inside, Buffer.from('e')]);
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();

/** Files of version 2 whose piece layers are correct. The piece hashes themselves are invented. */
function hashedFiles(count, piecesPerFile, pieceBytes = PIECE) {
  let padding = Buffer.alloc(32);
  for (let size = BLOCK; size < pieceBytes; size *= 2) {
    padding = sha256(Buffer.concat([padding, padding]));
  }
  const tree = {};
  const layers = {};
  for (let file = 0; file < count; file++) {
    const layer = Buffer.concat(
      Array.from({ length: piecesPerFile }, (_, piece) => sha256(Buffer.from(`${file}/${piece}`))),
    );
    let level = layer;
    for (let pad = padding; level.length > 32; pad = sha256(Buffer.concat([pad, pad]))) {
      if (level.length % 64 !== 0) level = Buffer.concat([level, pad]);
      const above = [];
      for (let at = 0; at < level.length; at += 64) above.push(sha256(level.subarray(at, at + 64)));
      level = Buffer.concat(above);
    }
    tree[`f${file}`] = { '': { length: piecesPerFile * pieceBytes, 'pieces root': level } };
    layers[level.toString('latin1')] = layer;
  }
  return { tree, layers };
}

function version1(files, bytesPerFile) {
  const pieces = Math.ceil((files * bytesPerFile) / PIECE);
  const list = Array.from({ length: files }, (_, file) => ({
    length: bytesPerFile,
    path: [`f${file}`],
  }));
  return { files: list, name: 'a', 'piece length': PIECE, pieces: Buffer.alloc(pieces * 20, 7) };
}
function version2({ tree, layers }, pieceBytes = PIECE) {
  const info = { 'file tree': tree, 'meta version': 2, name: 'a', 'piece length': pieceBytes };
  return encode({ info, 'piece layers': layers });
}
function hybrid(count, piecesPerFile) {
  const { tree, layers } = hashedFiles(count, piecesPerFile);
  // In the order of the tree.
  const files = Object.keys(tree)
    .sort()
    .map((name) => ({ length: piecesPerFile * PIECE, path: [name] }));
  const pieces = Buffer.alloc(count * piecesPerFile * 20, 7);
  const info = { ...version1(1, 1), files, pieces, 'file tree': tree, 'meta version': 2 };
  return encode({ info, 'piece layers': layers });
}

function measure(name, input, work) {
  const times = [];
  let heap = 0;
  for (let run = 0; run < WARM_UP + RUNS; run++) {
    const before = process.memoryUsage();
    const start = performance.now();
    work();
    const time = performance.now() - start;
    if (run < WARM_UP) continue;
    times.push(time);
    const after = process.memoryUsage();
    // Negative if garbage was collected meanwhile.
    heap = Math.max(
      heap,
      after.heapUsed - before.heapUsed + after.arrayBuffers - before.arrayBuffers,
    );
  }
  times.sort((one, other) => one - other);
  return {
    '': name,
    'input (KiB)': Math.ceil(input / 1024),
    'median (ms)': Number(times[Math.floor(RUNS / 2)].toFixed(2)),
    'slowest (ms)': Number(times[RUNS - 1].toFixed(2)),
    'allocated (MiB)': Number((heap / MIB).toFixed(1)),
  };
}

/** `refused` is part of the message of the expected problem. */
function torrent(name, bytes, refused) {
  if (bytes.length > MAX_BYTES) throw new Error(`${name} is larger than a provider may return`);
  return measure(name, bytes.length, () => {
    let problem;
    try {
      inspectTorrent(bytes, contentHasher);
    } catch (error) {
      problem = String(error);
    }
    if (refused === undefined ? problem !== undefined : !problem?.includes(refused)) {
      throw new Error(`${name}: ${problem ?? 'was accepted'}`);
    }
  });
}

const largest = Math.floor((MAX_BYTES - 1024) / 32);
const wrongRoot = hashedFiles(1, 2, BLOCK);
Object.assign(wrongRoot.tree.f0[''], { length: largest * BLOCK });
for (const key of Object.keys(wrongRoot.layers)) {
  wrongRoot.layers[key] = Buffer.alloc(largest * 32, 1);
}
console.log('Torrent metadata');
console.table([
  torrent('version 1, one file of 4 GiB', encode({ info: version1(1, 4096 * MIB) })),
  torrent('version 2, one file of 4 GiB', version2(hashedFiles(1, 16_384))),
  torrent('hybrid, 200 files of 5 MiB', hybrid(200, 20)),
  torrent('most files, version 1', encode({ info: version1(49_990, 1) })),
  torrent('most files, version 2', version2(hashedFiles(25_000, 2))),
  torrent('largest piece layer, wrong in the end', version2(wrongRoot, BLOCK), 'do not lead to'),
  torrent('250,001 values', encode({ info: Array.from({ length: 250_000 }, () => 0) }), 'too many'),
  torrent('one string', encode({ info: { ...version1(1, 1), x: Buffer.alloc(5 * MIB - 512) } })),
]);

const hash = 'a'.repeat(40);
const typical = `magnet:?xt=urn:btih:${hash}&dn=Synthetic&tr=https%3A%2F%2Ftracker.example%2Fannounce`;
// As many parameters as a link may have.
const trackers = Array.from({ length: 199 }, (_, index) => `&tr=https%3A%2F%2Ft${index}.example`);
const longest = `magnet:?xt=urn:btih:${hash}${trackers.join('')}`;
const sealer = (fill) =>
  createTokenSealer({ encryption: Buffer.alloc(32, fill), digest: Buffer.alloc(32, fill) });
const clock = { now: () => 1_750_000_000_000 };
const references = createReferenceCodec({ sealer: sealer(1), clock, ttlSeconds: 86_400 });
const guidOf = createReleaseGuid(sealer(2));
const provider = { id: 'bench', version: '1.0.0' };
const release = (ref) => ({ ref, category: 'movie', infoHash: hash, provenance: {} });
const page = Array.from({ length: 100 }, (_, index) => release(`item:${index}`));
const longestPage = page.map(({ ref }) => release(ref.padEnd(2048, 'x')));
const issue = (list) => () => {
  for (const one of list) {
    references.issue(provider, one);
    guidOf(provider, one.ref);
  }
};
const digest = sealer(3).digest;
const keyOf = ({ id, version }, ref) => digest(JSON.stringify([id, version, ref]));
const ledger = createIdentityLedger({ clock, keyOf });
for (let index = 0; index < 10_000; index++) {
  ledger.record(provider, `known:${index}`, { v1: hash, v2: null });
}
const [id] = longestPage.map((one) => references.issue(provider, one));

console.log('Everything else');
console.table([
  measure('typical magnet link', typical.length, () => readMagnet(typical)),
  measure('magnet link with 199 trackers', longest.length, () => readMagnet(longest)),
  measure('IDs and GUIDs of 100 releases', 0, issue(page)),
  measure('the same, longest references', 2048 * 100, issue(longestPage)),
  measure('opening the longest ID', id.length, () => references.open(id)),
  measure('refusing a forged ID', id.length, () => references.open(`A${id.slice(1)}`)),
  measure('100 lookups and records in a full ledger', 0, () => {
    for (const { ref } of page) {
      ledger.find(provider, ref);
      ledger.record(provider, ref, { v1: hash, v2: null });
    }
  }),
]);
