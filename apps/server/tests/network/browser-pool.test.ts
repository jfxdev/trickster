import type { Browser } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserPool,
  type BrowserPool,
} from '../../src/infrastructure/scraper/browser-pool.js';

const pools: BrowserPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

function start(options: Partial<Parameters<typeof createBrowserPool>[0]> = {}): BrowserPool {
  const pool = createBrowserPool({ env: process.env, ...options });
  pools.push(pool);
  return pool;
}

const signal = () => new AbortController().signal;
const browserOf = (pool: BrowserPool) =>
  pool.withContext({}, signal(), (context) => Promise.resolve(context.browser() as Browser));

describe('browser pool', () => {
  it('reuses one browser and closes every context', async () => {
    const pool = start();
    const [first, second] = await Promise.all([browserOf(pool), browserOf(pool)]);
    expect(first).toBe(second);

    await expect(
      pool.withContext({}, signal(), () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    const controller = new AbortController();
    await expect(
      pool.withContext({}, controller.signal, async (context) => {
        const page = await context.newPage();
        controller.abort();
        await page.waitForSelector('.never');
      }),
    ).rejects.toThrow('closed');

    expect(first.contexts()).toEqual([]);
  });

  it('opens nothing for an aborted call', async () => {
    const use = vi.fn(() => Promise.resolve());
    await expect(start().withContext({}, AbortSignal.abort(), use)).rejects.toThrow('abort');
    expect(use).not.toHaveBeenCalled();
  });

  it('runs pages inside the sandbox, without the server’s secrets', async () => {
    const pool = start({
      env: { ...process.env, TRICKSTER_API_KEY: 'do-not-pass-on' },
      // Lets the browser report its own command line.
      args: ['--enable-automation'],
    });
    const commandLine = await pool.withContext({}, signal(), async (context) => {
      const session = await (context.browser() as Browser).newBrowserCDPSession();
      return (await session.send('Browser.getBrowserCommandLine')).arguments.join(' ');
    });
    expect(commandLine).not.toContain('--no-sandbox');
    expect(commandLine).not.toContain('do-not-pass-on');
  });

  it('replaces a browser that crashed', async () => {
    const pool = start();
    const first = await browserOf(pool);
    // Waits for the event rather than a fixed time: a crash can take over a second to show.
    const disconnected = new Promise((resolve) => first.once('disconnected', resolve));
    const session = await first.newBrowserCDPSession();
    void session.send('Browser.crash').catch(() => undefined);
    await disconnected;
    expect(first.isConnected()).toBe(false);

    const second = await browserOf(pool);

    expect(second).not.toBe(first);
    expect(second.isConnected()).toBe(true);
  });

  it('reports a browser that cannot start, and tries again next time', async () => {
    const onLaunchFailure = vi.fn();
    const pool = start({ args: ['--user-data-dir=/nonexistent'], onLaunchFailure });
    await expect(browserOf(pool)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(browserOf(pool)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(onLaunchFailure).toHaveBeenCalledTimes(2);
  });

  it('accepts nothing once closed', async () => {
    const pool = start();
    await pool.close();
    await expect(browserOf(pool)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
