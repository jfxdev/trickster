import type { BrowserContextOptions, Page } from 'playwright-core';
import { expect } from 'vitest';
import {
  approveAndInstall,
  archiveOf,
  press,
  previewFile,
  previewNpm,
  stateIn,
  type PluginStage,
} from './plugins.js';

type Shot = (page: Page, name: string) => Promise<void>;

/**
 * Everything that can happen to a plugin, from the first look to its removal, with the real server and its
 * restarts. Each browser engine goes through it.
 */
export async function livePluginLife(
  stage: PluginStage,
  context: BrowserContextOptions = {},
  shot: Shot = () => Promise.resolve(),
): Promise<void> {
  stage.publishNpm();
  const { page, complaints } = await stage.open(context);
  const panel = page.getByRole('dialog', { name: 'lantern', exact: true });
  const openPanel = () => page.getByRole('button', { name: /^lantern/ }).click();
  const restartNotice = page.getByRole('main').getByText('Restart required');

  await page.getByText('No plugin is installed.').waitFor();
  await previewNpm(page);
  await page.getByText('Integrity verified').waitFor();
  await page.getByText('Publisher not verified').waitFor();
  await page.getByText('Operator approval required').waitFor();
  await shot(page, 'review');
  const dialog = page.getByRole('dialog');
  expect(await dialog.getByRole('button', { name: 'Install', exact: true }).isDisabled()).toBe(
    true,
  );
  await approveAndInstall(page);
  await page.getByText('Open the plugin to enable it.').waitFor();
  expect(await restartNotice.count()).toBe(0);
  await press(page, 'Open the plugin');

  await press(page, 'Enable');
  await page.getByText('not sandboxed').last().waitFor();
  await press(page, 'Enable');
  await panel.getByText('Starts with a restart').waitFor();
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  await restartNotice.waitFor();
  await stage.restart(page);
  await stateIn(page, 'Running').waitFor();
  expect(await restartNotice.count()).toBe(0);

  // An update: another version is stored beside the first, then chosen, and starts with a restart.
  await openPanel();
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
  await panel.getByText('Changes with a restart').waitFor();
  await shot(page, 'details');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  await page.getByText('1.0.0 →').waitFor();
  await stage.restart(page);
  await stateIn(page, 'Running').waitFor();

  await openPanel();
  await press(page, 'Roll back to 1.0.0');
  await press(page, 'Roll back');
  await panel.getByText('Changes with a restart').waitFor();
  await page.keyboard.press('Escape');
  await stage.restart(page);
  await stateIn(page, 'Running').waitFor();

  await openPanel();
  await press(page, 'Remove 1.1.0');
  await press(page, 'Remove');
  await page.getByText('Version 1.1.0 of lantern was removed').waitFor();
  await press(page, 'Disable');
  await press(page, 'Disable');
  await panel.getByText('Stopped, still loaded').waitFor();
  await panel.getByRole('button', { name: 'Remove', exact: true }).click();
  await press(page, 'Remove');
  await page.getByText('lantern was removed').waitFor();
  await page.getByText('Removed, but loaded until the restart').waitFor();
  await stage.restart(page);
  await page.getByText('No plugin is installed.').waitFor();
  expect(complaints).toEqual([]);
}
