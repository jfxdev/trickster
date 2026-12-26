import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  webkit,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from 'playwright-core';
import { build } from 'vite';
import { createApiHarness, type ApiOptions } from '../../../server/tests/support/api.js';
import { PASSWORD } from '../../../../tests/support/env.js';
import { SOURCES } from './sources.js';

/** WebKit says so on a reload. It is about shared memory, which nothing here uses. */
const NOT_ISOLATED = 'This document is not cross-origin isolated';

/**
 * Builds the web UI as for production, serves it with the real server around fake providers, and opens it in
 * a real browser. Reports whatever the page complains about, which includes the content security policy.
 */
export async function createUiHarness(engine: 'chromium' | 'webkit' = 'chromium') {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-ui-'));
  const harness = createApiHarness();
  let browser: Browser | undefined;
  try {
    await build({
      root: fileURLToPath(new URL('../..', import.meta.url)),
      configFile: fileURLToPath(new URL('../../vite.config.ts', import.meta.url)),
      logLevel: 'error',
      build: { outDir: directory, emptyOutDir: true },
    });
    const executablePath =
      engine === 'chromium' ? process.env['TRICKSTARR_TEST_BROWSER'] : undefined;
    browser = await { chromium, webkit }[engine].launch(
      executablePath === undefined ? {} : { executablePath },
    );
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    harness.remove();
    throw error;
  }
  const ready = browser;

  return {
    start: async (options: ApiOptions = {}) => {
      const { application, logs } = await harness.start({
        sources: SOURCES,
        uiDirectory: directory,
        ...options,
        env: { TRICKSTARR_PUBLIC_URL: '', ...options.env },
      });
      const address = await application.start();
      return {
        address,
        logs,
        /** Ends the server and leaves the browser open. */
        stop: () => application.stop(),
        open: async (path = '/ui/', context: BrowserContextOptions = {}) => {
          const opened = await ready.newContext({ reducedMotion: 'reduce', ...context });
          opened.setDefaultTimeout(5000);
          const page = await opened.newPage();
          const complaints: string[] = [];
          const requests: string[] = [];
          page.on('console', (message) => {
            if (!['error', 'warning'].includes(message.type())) return;
            if (!message.text().startsWith(NOT_ISOLATED)) complaints.push(message.text());
          });
          page.on('pageerror', (error) => complaints.push(error.message));
          page.on('request', (request) => requests.push(request.url()));
          await page.goto(`${address}${path}`);
          return { page, complaints, requests };
        },
      };
    },
    /** Ends the servers and pages of one test. */
    stop: async () => {
      await Promise.all(ready.contexts().map((context) => context.close()));
      await harness.stop();
    },
    close: async () => {
      await ready.close();
      harness.remove();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export async function signIn(page: Page, password = PASSWORD): Promise<void> {
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export async function find(page: Page, title: string): Promise<void> {
  await page.getByRole('searchbox', { name: 'Title' }).fill(title);
  await page.keyboard.press('Enter');
}

/** Small, with a finger instead of a mouse. */
export const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };

/** Runs a script in the page. As text, because its types are those of a browser. */
export const inPage = <T>(page: Page, script: string): Promise<T> => page.evaluate<T>(script);
