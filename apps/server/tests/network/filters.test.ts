import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { DEFAULT_LIMITS } from '@trickstarr/server';
import { afterAll, describe, expect, it } from 'vitest';
import { createAdBlocker } from '../../src/infrastructure/scraper/ad-blocker.js';
import { loadFilterLists } from '../../src/infrastructure/scraper/filter-lists.js';
import { createNetworkRuntime } from '../../src/infrastructure/scraper/network-runtime.js';
import { systemClock } from '../../src/infrastructure/system-clock.js';

const root = mkdtempSync(join(tmpdir(), 'trickstarr-filters-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const RULE = '||ads.fixture.example^\n';
const digest = createHash('sha256').update(RULE).digest('hex');
const lock = (sha256 = digest) =>
  JSON.stringify({
    version: 1,
    lists: [{ name: 'extra.txt', url: 'https://lists.example/extra.txt', sha256, license: 'MIT' }],
  });

function directory(name: string, files: Record<string, string>): URL {
  const path = join(root, name);
  mkdirSync(join(path, 'vendor'), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
  return pathToFileURL(`${path}/`);
}

const blocks = (lists: readonly string[], url: string, type = 'script') =>
  createAdBlocker(lists).blocks({ url, sourceUrl: 'https://site.example/', type });

describe('filter lists', () => {
  it('ships built-in rules that work without any download', () => {
    const { lists } = loadFilterLists();
    expect(blocks(lists, 'https://securepubads.g.doubleclick.net/tag.js')).toBe(true);
    expect(blocks(lists, 'https://site.example/ads/banner.js')).toBe(true);
    expect(blocks(lists, 'https://site.example/frame', 'document')).toBe(false);
    expect(blocks(lists, 'https://site.example/app.js', 'something-new')).toBe(false);
  });

  it('adds a downloaded list that matches its digest', () => {
    const at = directory('good', {
      'trickstarr.txt': '',
      'filters.lock.json': lock(),
      'vendor/extra.txt': RULE,
    });
    const { lists, missing } = loadFilterLists(at);
    expect(missing).toEqual([]);
    expect(blocks(lists, 'https://ads.fixture.example/a.js')).toBe(true);
  });

  it('starts without a list that was not downloaded, and says so', async () => {
    const at = directory('absent', { 'trickstarr.txt': '', 'filters.lock.json': lock() });
    expect(loadFilterLists(at).missing).toEqual(['extra.txt']);

    const logger = createFakeLogger();
    const runtime = createNetworkRuntime({
      limits: DEFAULT_LIMITS,
      clock: systemClock,
      logger,
      env: {},
      filterDirectory: at,
    });
    expect(logger.entries[0]).toMatchObject({ level: 'warn', fields: { missing: 'extra.txt' } });
    await runtime.close(0);
  });

  it.each([
    ['a changed list', { 'filters.lock.json': lock(), 'vendor/extra.txt': `${RULE}@@*\n` }],
    ['no built-in list', { 'filters.lock.json': lock(), 'trickstarr.txt': undefined }],
    ['no lock', {}],
    ['a lock that is not JSON', { 'filters.lock.json': '{' }],
    ['a malformed lock', { 'filters.lock.json': '{"version":2}' }],
  ])('refuses to start with %s', (name, files) => {
    const present = Object.entries({ 'trickstarr.txt': '', ...files }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    );
    const at = directory(name.replaceAll(' ', '-'), Object.fromEntries(present));
    expect(() => loadFilterLists(at)).toThrow(expect.objectContaining({ code: 'ASSETS_INVALID' }));
  });

  it('refuses a file that cannot be read', () => {
    const at = directory('unreadable', {});
    mkdirSync(join(root, 'unreadable', 'trickstarr.txt'));
    expect(() => loadFilterLists(at)).toThrow('Invalid filter assets');
  });
});
