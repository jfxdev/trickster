import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  plugin,
  plugins,
  pluginVersion,
  problem,
  provider,
  SIGNED_IN,
  status,
} from '../support/data.js';
import { closeAll, openApp, refreshSession } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET status': status(),
    'GET plugins': plugins(),
    'GET v1/providers': { providers: [] },
  });
  await refreshSession();
});
afterEach(async () => {
  await closeAll();
  vi.unstubAllGlobals();
});
const broken = () => json(problem('INTERNAL', 'Broken'), 500);

describe('overview', () => {
  it('describes the service and its providers', async () => {
    server.routes['GET v1/providers'] = {
      providers: [
        provider('one'),
        provider('two'),
        provider('three', { health: 'blocked' }),
        provider('four', { lifecycle: 'disabled' }),
      ],
    };
    const page = await openApp('/overview');
    const text = page.text();
    expect(text).toContain('Accepting work');
    expect(text).toContain('1.2.3');
    expect(text).toContain('Configuration file');
    const counts = page.all('.counts li').map((element) => element.textContent);
    expect(counts).toEqual(['Healthy 2', 'Blocked 1', 'Disabled 1']);
    expect(page.one('.attention').textContent).toContain('three');
    expect(page.one('.attention').textContent).not.toContain('four');
    expect(page.link('Swagger UI').href).toBe('http://localhost:8080/docs/');
  });

  it('says that nothing is installed, or that a restart is due', async () => {
    server.routes['GET status'] = status({ ready: false, pluginMode: 'managed' });
    server.routes['GET plugins'] = plugins({ restartRequired: true });
    const page = await openApp('/overview');
    expect(page.text()).toContain('Restart required');
    expect(page.text()).toContain('Stopping');
    expect(page.text()).toContain('Plugin store');
    expect(page.text()).toContain('None are installed');
  });

  it('loses only the part that failed, and recovers', async () => {
    server.routes['GET v1/providers'] = broken;
    const page = await openApp('/overview');
    expect(page.text()).toContain('Accepting work');
    expect(page.text()).toContain('The server failed');
    server.routes['GET v1/providers'] = { providers: [provider('one')] };
    await page.click('Refresh');
    expect(page.text()).toContain('Healthy 1');
    expect(page.all('[role="alert"]')).toHaveLength(0);
  });

  it('waits, and stops waiting when the page is left', async () => {
    server.routes['GET status'] = () => pending().promise;
    const page = await openApp('/overview');
    expect(page.text()).toContain('Asking the server…');
    expect(page.button('Refresh').disabled).toBe(true);
    await page.click('Diagnostics');
    expect(server.to('GET status')[0]?.init.signal?.aborted).toBe(true);
  });
});

describe('providers', () => {
  it('lists what each can do and how it behaves', async () => {
    server.routes['GET v1/providers'] = {
      providers: [
        provider('one', {
          categories: ['game', 'movie'],
          searchFields: ['year', 'language'],
          pagination: { mode: 'cursor', maxPageSize: 40 },
          health: 'rate-limited',
          retryAfterMs: 61_000,
          deprecation: {
            since: '2026-01-01',
            message: 'The source closes.',
            removalDate: '2026-06-01',
            replacementId: 'two',
          },
        }),
        provider('two'),
      ],
    };
    const page = await openApp('/providers');
    const [one, two] = page
      .all('article')
      .map((element) => element.textContent.replaceAll(/\s+/g, ' '));
    expect(one).toContain('Rate limited');
    expect(one).toContain('rests for 2 min');
    expect(one).toContain('Movies, Games');
    expect(one).toContain('title, year, language');
    expect(one).toContain('Up to 40 per page');
    expect(one).toContain('It will be removed on 2026-06-01.');
    expect(one).toContain('Use two instead.');
    expect(two).toContain('One page only');
    expect(two).not.toContain('Deprecated');
  });

  it('explains why there are none, or what went wrong', async () => {
    const page = await openApp('/providers');
    expect(page.text()).toContain('Trickster comes without providers.');
    server.routes['GET v1/providers'] = broken;
    await page.click('Refresh');
    expect(page.text()).toContain('The server failed');
  });
});

describe('plugins', () => {
  it('shows versions, where they come from and what a restart changes', async () => {
    const npm = {
      type: 'npm' as const,
      registry: 'https://registry.example',
      package: '@scope/one',
      version: '1.0.0',
      integrity: 'sha512-x',
    };
    const github = {
      type: 'github' as const,
      repository: 'owner/two',
      tag: 'v2',
      asset: 'two.tgz',
      assetSha256: 'd'.repeat(64),
    };
    server.routes['GET plugins'] = plugins({
      restartRequired: true,
      removed: [{ id: 'gone', version: '3.0.0', state: 'stopped', activeCalls: 0 }],
      plugins: [
        plugin('one', { versions: [pluginVersion('1.0.0', { source: npm })] }),
        plugin('two', {
          state: 'version-pending',
          desiredVersion: '2.0.0',
          previousVersion: '1.0.0',
          pendingActivation: true,
          versions: [
            pluginVersion('2.0.0', { source: github, compatible: false }),
            pluginVersion('1.0.0'),
          ],
        }),
        plugin('three', { state: 'stopped', enabled: false, pendingActivation: true }),
        plugin('four', { state: 'disabled', enabled: false, activeVersion: null }),
      ],
    });
    const page = await openApp('/plugins');
    const [one, two, three, four] = page
      .all('article')
      .map((element) => element.textContent.replaceAll(/\s+/g, ' '));
    expect(one).toContain('Running');
    expect(one).toContain('@scope/one@1.0.0 from https://registry.example');
    expect(two).toContain('Changes with a restart');
    expect(two).toContain('two.tgz of owner/two v2');
    expect(two).toContain('Does not fit this server');
    expect(two).toContain('loaded, previous');
    // It refuses calls already, so nothing may say that it runs.
    expect(three).toContain('Stopped, still loaded');
    expect(three).not.toMatch(/running/i);
    expect(four).toContain('Disabled');
    expect(page.text()).toContain('Restart required');
    expect(page.text()).toMatch(/loaded until the restart\s*gone 3\.0\.0\s*Stopped/);
    expect(page.text()).toContain('is not sandboxed');
  });

  it('promises no operation that the server does not have', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const page = await openApp('/plugins');
    expect(page.text()).toContain('Read-only for now');
    const main = page.all('main button').map(({ textContent }) => textContent.trim());
    expect(main).toEqual(['Refresh']);
  });

  it.each([
    ['manual', 'Plugins come from the configuration file'],
    ['managed', 'No plugin is installed.'],
  ] as const)('explains an empty list in %s mode', async (mode, text) => {
    server.routes['GET plugins'] = plugins({ mode });
    const page = await openApp('/plugins');
    expect(page.text()).toContain(text);
  });

  it('says if the store cannot be read', async () => {
    const body = problem('UNAVAILABLE', 'The plugin store cannot be read', {
      details: ['corrupt'],
    });
    server.routes['GET plugins'] = () => json(body, 503);
    const page = await openApp('/plugins');
    expect(page.text()).toContain('The plugin store cannot be read.');
    expect(page.text()).toContain('corrupt');
  });
});

it('says that diagnostics are not there yet', async () => {
  const page = await openApp('/diagnostics');
  expect(page.text()).toContain('the server has no operation for them yet');
  expect(page.all('main button')).toHaveLength(0);
});
