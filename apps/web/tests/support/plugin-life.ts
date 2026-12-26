import type { BrowserContextOptions, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { createUiHarness } from './browser.js';
import {
  approveAndInstall,
  archiveOf,
  createPluginStage,
  press,
  previewFile,
  previewNpm,
  stateIn,
  type PluginStage,
} from './plugins.js';

type Ui = Awaited<ReturnType<typeof createUiHarness>>;
const restartNotice = (page: Page) => page.getByRole('main').getByText('Restart required');
const pluginPanel = (page: Page) => ({
  dialog: page.getByRole('dialog', { name: 'lantern', exact: true }),
  open: () => page.getByRole('button', { name: /^lantern/ }).click(),
});

/**
 * One continuous browser context and store per viewport. Each transition gets its own test
 * deadline because creating five real Fastify instances can exhaust a single deadline under load.
 */
export function describePluginLife(ui: Ui, name: string, context?: BrowserContextOptions): void {
  describe(name, { concurrent: false, shuffle: false }, () => {
    let stage: PluginStage;
    let closeStage: (() => Promise<void>) | undefined;
    let page: Page;
    let complaints: string[];
    let completed = 0;

    beforeAll(async () => {
      stage = await createPluginStage(ui);
      closeStage = stage.close;
      stage.publishNpm();
      ({ page, complaints } = await stage.open(context));
    });
    afterAll(async () => {
      try {
        await ui.stop();
      } finally {
        await closeStage?.();
      }
    });

    function step(number: number, label: string, run: () => Promise<void>): void {
      it(label, async ({ skip }) => {
        if (completed !== number - 1) skip('Requires the preceding lifecycle transition');
        await run();
        completed = number;
      });
    }

    step(1, 'previews npm and approves the installation', async () => {
      await page.getByText('No plugin is installed.').waitFor();
      await previewNpm(page);
      await page.getByText('Integrity verified').waitFor();
      await page.getByText('Publisher not verified').waitFor();
      await page.getByText('Operator approval required').waitFor();
      const dialog = page.getByRole('dialog');
      expect(await dialog.getByRole('button', { name: 'Install', exact: true }).isDisabled()).toBe(
        true,
      );
      await approveAndInstall(page);
      await page.getByText('Open the plugin to enable it.').waitFor();
      expect(await restartNotice(page).count()).toBe(0);
      await press(page, 'Open the plugin');
      await pluginPanel(page).dialog.waitFor();
    });

    step(2, 'enables the plugin on restart', async () => {
      const panel = pluginPanel(page);
      await press(page, 'Enable');
      await page.getByText('not sandboxed').last().waitFor();
      await press(page, 'Enable');
      await panel.dialog.getByText('Starts with a restart').waitFor();
      await page.keyboard.press('Escape');
      await panel.dialog.waitFor({ state: 'hidden' });
      await restartNotice(page).waitFor();
      await stage.restart(page);
      await stateIn(page, 'Running').waitFor();
      expect(await restartNotice(page).count()).toBe(0);
    });

    step(3, 'installs an archive and selects the update on restart', async () => {
      const panel = pluginPanel(page);
      await panel.open();
      await press(page, 'Get another version');
      await previewFile(page, archiveOf('1.1.0'));
      await page.getByText('Integrity not verified').waitFor();
      await approveAndInstall(page);
      await page.getByText('The chosen version is still 1.0.0.').waitFor();
      await press(page, 'Open the plugin');
      await press(page, 'Use 1.1.0');
      const use = page.getByRole('button', { name: 'Use this version' });
      expect(await use.isDisabled()).toBe(true);
      await page.getByRole('checkbox').check();
      await use.click();
      await panel.dialog.getByText('Changes with a restart').waitFor();
      await page.keyboard.press('Escape');
      await panel.dialog.waitFor({ state: 'hidden' });
      await page.getByText('1.0.0 →').waitFor();
      await stage.restart(page);
      await stateIn(page, 'Running').waitFor();
      await page.getByRole('button', { name: /^lantern.*1\.1\.0.*Running/ }).waitFor();
    });

    step(4, 'rolls back to the previous version on restart', async () => {
      const panel = pluginPanel(page);
      await panel.open();
      await press(page, 'Roll back to 1.0.0');
      await press(page, 'Roll back');
      await panel.dialog.getByText('Changes with a restart').waitFor();
      await page.keyboard.press('Escape');
      await panel.dialog.waitFor({ state: 'hidden' });
      await stage.restart(page);
      await stateIn(page, 'Running').waitFor();
      await page.getByRole('button', { name: /^lantern.*1\.0\.0.*Running/ }).waitFor();
    });

    step(5, 'removes a version, disables the plugin and removes it across restart', async () => {
      const panel = pluginPanel(page);
      await panel.open();
      await press(page, 'Remove 1.1.0');
      await press(page, 'Remove');
      await page.getByText('Version 1.1.0 of lantern was removed').waitFor();
      await press(page, 'Disable');
      await press(page, 'Disable');
      await panel.dialog.getByText('Stopped, still loaded').waitFor();
      await panel.dialog.getByRole('button', { name: 'Remove', exact: true }).click();
      await press(page, 'Remove');
      await page.getByText('lantern was removed').waitFor();
      await page.getByText('Removed, but loaded until the restart').waitFor();
      await stage.restart(page);
      await page.getByText('No plugin is installed.').waitFor();
      expect(complaints).toEqual([]);
    });
  });
}
