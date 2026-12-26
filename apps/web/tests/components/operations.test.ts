import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plugins, problem, provider, SIGNED_IN, status } from '../support/data.js';
import { closeAll, openApp, refreshSession, settle } from '../support/mount.js';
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
    expect(page.text()).toContain('Trickstarr comes without providers.');
    server.routes['GET v1/providers'] = broken;
    await page.click('Refresh');
    expect(page.text()).toContain('The server failed');
  });
});

describe('diagnostics', () => {
  const detail = {
    version: '1.0.0',
    lifecycle: 'ready',
    manifestValid: true,
    active: 0,
    abandoned: 0,
    circuit: { state: 'closed', retryAfterMs: null, active: 0, queued: 0 },
    metrics: [],
    errors: [],
  };

  it('explains when there are no providers, and retries a list failure', async () => {
    server.routes['GET v1/providers'] = broken;
    const page = await openApp('/diagnostics');
    expect(page.text()).toContain('The server failed');
    server.routes['GET v1/providers'] = { providers: [] };
    await page.click('Retry');
    expect(page.text()).toContain('No providers to diagnose');
  });

  it('cancels a pending diagnostic when asked and when switching providers', async () => {
    server.routes['GET v1/providers'] = { providers: [provider('one'), provider('two')] };
    server.routes['GET diagnostics/one'] = detail;
    server.routes['GET diagnostics/two'] = {
      ...detail,
      lifecycle: 'disabled',
      manifestValid: false,
    };
    const waiting = pending();
    server.routes['POST diagnostics/one'] = () => waiting.promise;
    const page = await openApp('/diagnostics');
    await page.fill('Provider', 'one');
    await page.click('Probe health');
    expect(page.text()).toContain('Running diagnostic…');
    await page.click('Cancel');
    expect(server.to('POST diagnostics/one')[0]?.init.signal?.aborted).toBe(true);
    await page.click('Reset circuit');
    await page.fill('Provider', 'two');
    expect(server.to('POST diagnostics/one')[1]?.init.signal?.aborted).toBe(true);
    expect(page.text()).toContain('Invalid or incompatible');
    expect(page.button('Probe health').disabled).toBe(true);
    expect(page.button('Reset circuit').disabled).toBe(true);
  });

  it('clears the previous provider details while the new selection loads and if it fails', async () => {
    server.routes['GET v1/providers'] = { providers: [provider('one'), provider('two')] };
    server.routes['GET diagnostics/one'] = detail;
    const loading = pending();
    server.routes['GET diagnostics/two'] = () => loading.promise;
    const page = await openApp('/diagnostics');
    await page.fill('Provider', 'one');
    expect(page.button('Probe health').disabled).toBe(false);
    await page.fill('Provider', 'two');
    expect(page.text()).toContain('Loading diagnostics…');
    expect(page.text()).not.toContain('Valid and SDK compatible');
    expect(page.text()).not.toContain('Probe health');

    loading.resolve(broken());
    await settle();
    expect(page.text()).toContain('The server failed');
    expect(page.text()).not.toContain('Calls since startup');
    expect(page.text()).not.toContain('Reset circuit');
  });

  it('keeps the diagnostic failure and retry hint when the status refresh fails', async () => {
    server.routes['GET v1/providers'] = { providers: [provider('one')] };
    server.routes['GET diagnostics/one'] = detail;
    server.routes['POST diagnostics/one'] = {
      kind: 'failure',
      code: 'RATE_LIMITED',
      message: 'The source limits the rate of requests',
      retryAfterMs: 61_000,
    };
    const page = await openApp('/diagnostics');
    await page.fill('Provider', 'one');
    server.routes['GET diagnostics/one'] = broken;
    await page.click('Probe health');
    expect(server.to('GET diagnostics/one')).toHaveLength(2);
    expect(page.text()).toContain('RATE_LIMITED');
    expect(page.text()).toContain('Try again in 2 min.');
  });

  it('handles reset explanations and failed requests', async () => {
    server.routes['GET v1/providers'] = { providers: [provider('one')] };
    server.routes['GET diagnostics/one'] = broken;
    const page = await openApp('/diagnostics');
    await page.fill('Provider', 'one');
    expect(page.text()).toContain('The server failed');
    server.routes['GET diagnostics/one'] = detail;
    await page.click('Refresh');

    for (const [status, message] of [
      ['reset', 'Reset complete'],
      ['busy', 'Provider busy'],
      ['cooldown', 'Cooling down'],
      ['protected', 'Await source recovery'],
      ['unavailable', 'Reset unavailable'],
    ]) {
      server.routes['POST diagnostics/one'] = { kind: 'reset', status };
      await page.click('Reset circuit');
      expect(page.text()).toContain(message);
    }

    server.routes['POST diagnostics/one'] = broken;
    await page.click('Probe health');
    expect(page.text()).toContain('The server failed');
  });
});
