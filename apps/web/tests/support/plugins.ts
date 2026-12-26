import type { BrowserContextOptions, Page } from 'playwright-core';
import {
  publishGithub,
  publishNpm,
  SOURCE_HOSTS,
} from '../../../server/tests/support/acquisition.js';
import { pluginArchive } from '../../../server/tests/support/archive.js';
import { startFixtureNetwork } from '../../../server/tests/support/fixture-network.js';
import { dataDirectory } from '../../../server/tests/support/plugin-store.js';
import { signIn, type createUiHarness } from './browser.js';

type Ui = Awaited<ReturnType<typeof createUiHarness>>;

/** An invented plugin. Every version has other content. */
export const archiveOf = (version = '1.0.0', extra = ''): Buffer =>
  pluginArchive({ id: 'lantern', version }, `${version} ${extra}`);

/** A server that keeps its plugins in a store, with npm and GitHub played by a local server. */
export async function createPluginStage(ui: Ui) {
  const network = await startFixtureNetwork(SOURCE_HOSTS);
  let data = dataDirectory();
  let port = '0';
  let running: Awaited<ReturnType<Ui['start']>> | undefined;

  const start = async () => {
    running = await ui.start({
      sources: [],
      env: {
        TRICKSTARR_PLUGIN_MODE: 'managed',
        TRICKSTARR_DATA_DIR: data.root,
        TRICKSTARR_PORT: port,
      },
      network: network.overrides,
    });
    // The browser has to find the next one at the same place.
    port = new URL(running.address).port;
    return running;
  };
  return {
    network,
    publishNpm: (version?: string, extra?: string) => {
      publishNpm(network, archiveOf(version, extra));
    },
    publishGithub: (...options: Parameters<typeof archiveOf>) => {
      publishGithub(network, archiveOf(...options));
    },
    /** Opens the plugins with a session. */
    open: async (context?: BrowserContextOptions) => {
      const { open } = await start();
      const opened = await open('/ui/plugins', context);
      await signIn(opened.page);
      await opened.page.getByRole('heading', { level: 1, name: 'Plugins' }).waitFor();
      return opened;
    },
    /** What an operator does when the page says so. All sessions end. */
    restart: async (page: Page) => {
      await running?.stop();
      await start();
      await page.reload();
      await signIn(page);
      await page.getByRole('heading', { level: 1, name: 'Plugins' }).waitFor();
    },
    reset: () => {
      network.reset();
      data.remove();
      data = dataDirectory();
      port = '0';
    },
    close: async () => {
      data.remove();
      await network.close();
    },
  };
}
export type PluginStage = Awaited<ReturnType<typeof createPluginStage>>;

/** What is in front. A dialog covers the panel, which comes later in the document. */
const dialog = (page: Page) =>
  page.locator('dialog[open], body:not(:has(dialog[open])) [role="dialog"]');
export const press = (page: Page, name: string | RegExp) =>
  dialog(page).getByRole('button', { name, exact: true }).click();

/** Leads to the review of the package that the fake npm publishes. */
export async function previewNpm(page: Page, digest = ''): Promise<void> {
  await page.getByRole('main').getByRole('button', { name: 'Install', exact: true }).click();
  await dialog(page).getByLabel('Package').fill('@owner/plugin');
  await dialog(page).getByLabel('Exact version').fill('1.0.0');
  if (digest !== '') await dialog(page).getByLabel('Digest from the author').fill(digest);
  await press(page, 'Preview');
}

export async function previewFile(page: Page, content: Buffer): Promise<void> {
  await dialog(page).getByRole('radio', { name: 'File' }).check();
  await dialog(page)
    .getByLabel('Plugin archive')
    .setInputFiles({ name: 'lantern.tgz', mimeType: 'application/gzip', buffer: content });
  await press(page, 'Preview');
}

export async function approveAndInstall(page: Page): Promise<void> {
  await dialog(page).getByRole('checkbox').check();
  await press(page, 'Install');
  await dialog(page).getByText('is installed').waitFor();
}

export const stateIn = (page: Page, state: string) =>
  page.getByRole('list', { name: 'Installed plugins' }).getByText(state, { exact: true });
