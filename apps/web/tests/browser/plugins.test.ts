import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { request as forward } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { createUiHarness, inPage, PHONE, signIn } from '../support/browser.js';
import { dataDirectory, installRequest } from '../../../server/tests/support/plugin-store.js';
import { declarativeBundle } from '../../../../tests/support/declarative-plugin.js';
import { API_KEY } from '../../../../tests/support/env.js';
import { violations } from '../support/accessibility.js';
import { describePluginLife } from '../support/plugin-life.js';
import {
  approveAndInstall,
  archiveOf,
  createPluginStage,
  press,
  previewFile,
  previewNpm,
} from '../support/plugins.js';

const ui = await createUiHarness();
const stage = await createPluginStage(ui);
const isolated = it.extend({
  cleanup: [
    async ({ onTestFinished }, use) => {
      onTestFinished(async () => {
        await ui.stop();
        stage.reset();
      });
      await use(undefined);
    },
    { auto: true },
  ],
});
afterAll(async () => {
  await ui.close();
  await stage.close();
});

describePluginLife(ui, 'the life of a plugin on desktop');
describePluginLife(ui, 'the life of a plugin on a phone', PHONE);

it('shows declarative plugins and their digests without management actions', async () => {
  const data = dataDirectory();
  try {
    const { pin } = declarativeBundle(data.base, 'declared');
    const { open } = await ui.start({
      sources: [],
      env: { TRICKSTARR_PLUGIN_MODE: 'declarative', TRICKSTARR_DATA_DIR: data.root },
      settings: { plugins: { bundleDirectory: data.base, desired: [pin] } },
    });
    const { page, complaints } = await open('/ui/plugins');
    await signIn(page);
    await page
      .getByText('Edit the plugin declaration and restart the server to apply changes.')
      .waitFor();
    await page.getByRole('button', { name: /declared.*Running/ }).click();
    const details = page.getByRole('dialog');
    await details.getByText(pin.artifactSha256).waitFor();
    expect(
      await details
        .getByRole('button', { name: /disable|enable|remove|get another version/i })
        .count(),
    ).toBe(0);
    expect(await page.getByRole('button', { name: 'Install', exact: true }).count()).toBe(0);
    expect(complaints).toEqual([]);
  } finally {
    await ui.stop();
    data.remove();
  }
});

describe('GitHub installation', () => {
  isolated('can begin with a GitHub release', async () => {
    stage.publishGithub();
    const { page, complaints } = await stage.open();
    await page.getByRole('main').getByRole('button', { name: 'Install', exact: true }).click();
    await page.getByRole('radio', { name: 'GitHub release' }).check();
    await page.getByLabel('Repository').fill('owner/plugin');
    await page.getByLabel('Release tag').fill('v1.0.0');
    await page.getByLabel('File of the release').fill('plugin.tgz');
    await press(page, 'Preview');
    await page.getByText('Integrity verified').waitFor();
    await page.getByText('plugin.tgz of owner/plugin v1.0.0').waitFor();
    await approveAndInstall(page);
    expect(complaints).toEqual([]);
  });
});

describe('what goes wrong', () => {
  isolated('an archive that is not the expected one is not even shown', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    await previewNpm(page, '0'.repeat(64));
    await page.getByText('Do not trust this content').waitFor();
    expect(await page.getByRole('checkbox').count()).toBe(0);
  });

  isolated('an archive that is replaced after the approval is not installed', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    await previewNpm(page);
    await page.getByRole('checkbox').check();
    stage.publishNpm('1.0.0', 'replaced');
    await press(page, 'Install');
    await page.getByText('Do not trust this content').waitFor();
    await press(page, 'Close');
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByText('No plugin is installed.').waitFor();
  });

  isolated('other content for an installed version cannot be approved', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    await previewNpm(page);
    await approveAndInstall(page);
    await press(page, 'Done');
    await page.getByRole('main').getByRole('button', { name: 'Install', exact: true }).click();
    await previewFile(page, archiveOf('1.0.0', 'other'));
    await page.getByText('This version is installed with other content').waitFor();
    const install = page.getByRole('dialog').getByRole('button', { name: 'Install', exact: true });
    expect(await install.count()).toBe(0);
  });

  isolated(
    'a file that is no plugin is refused, and a source that has nothing says so',
    async () => {
      const { page } = await stage.open();
      await previewNpm(page);
      await page.getByRole('alert').getByText('PACKAGE_NOT_FOUND').waitFor();
      await previewFile(page, Buffer.from('not an archive'));
      await page.getByRole('alert').getByText('ARCHIVE_INVALID', { exact: true }).waitFor();
    },
  );
});

describe('the session', () => {
  isolated(
    'that ends during an installation leads to signing in, and nothing is installed',
    async () => {
      stage.publishNpm();
      const { page } = await stage.open();
      await previewNpm(page);
      await page.getByRole('checkbox').check();
      await page.context().clearCookies();
      await press(page, 'Install');
      await page.getByLabel('Password').waitFor();
      expect(await page.getByRole('dialog').count()).toBe(0);
      await signIn(page);
      await page.getByText('No plugin is installed.').waitFor();
    },
  );

  isolated('is not enough to change plugins without the token of the page', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    await previewNpm(page);
    await approveAndInstall(page);
    await press(page, 'Done');
    const statuses = await inPage<number[]>(
      page,
      `Promise.all([
        fetch('/ui/api/plugins/lantern/enable', { method: 'POST' }),
        fetch('/ui/api/plugins/lantern', { method: 'DELETE' }),
        fetch('/ui/api/plugin-previews/upload', { method: 'POST', body: new Blob(['x']) }),
      ]).then((all) => all.map(({ status }) => status))`,
    );
    expect(statuses).toEqual([403, 403, 403]);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('list', { name: 'Installed plugins' }).getByText('Disabled').waitFor();
  });

  isolated('never brings the API key to the browser', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    const bodies: string[] = [];
    page.on('response', (response) => {
      void response.text().then((text) => bodies.push(text));
    });
    await previewNpm(page);
    await approveAndInstall(page);
    await page.reload();
    await page.getByRole('list', { name: 'Installed plugins' }).waitFor();
    expect(bodies.length).toBeGreaterThan(3);
    expect(bodies.join('\n')).not.toContain(API_KEY);
    expect(await inPage(page, 'localStorage.length')).toBe(0);
  });
});

describe('the connection', () => {
  isolated('has to be encrypted unless the operator has decided otherwise', async () => {
    const { open } = await ui.start({ env: { TRICKSTARR_ALLOW_INSECURE_HTTP: 'false' } });
    const { page } = await open();
    await page.getByText('TLS_REQUIRED').waitFor();
    expect(await page.getByLabel('Password').count()).toBe(0);
  });

  isolated('works through a proxy with TLS, where the cookie is for TLS only', async () => {
    const { open } = await ui.start({
      env: { TRICKSTARR_ALLOW_INSECURE_HTTP: 'false', TRICKSTARR_TRUSTED_PROXIES: '127.0.0.1' },
    });
    const { page, complaints } = await open('/ui/', { ignoreHTTPSErrors: true });
    await page.getByText('TLS_REQUIRED').waitFor();
    const backend = new URL(page.url());
    const proxy = createServer(stage.network.identity, (request, response) => {
      const headers = {
        ...request.headers,
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '192.0.2.7',
      };
      const { url, method } = request;
      const passed = forward({ port: backend.port, path: url, method, headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      request.pipe(passed);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      complaints.length = 0;
      const { port } = proxy.address() as AddressInfo;
      await page.goto(`https://127.0.0.1:${String(port)}/ui/plugins`);
      await signIn(page);
      await page.getByRole('heading', { level: 1, name: 'Plugins' }).waitFor();
      await page.getByRole('button', { name: 'Refresh' }).click();
      const [cookie] = await page.context().cookies(`https://127.0.0.1:${String(port)}/ui/api/`);
      expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict' });
      expect(complaints).toEqual([]);
    } finally {
      await page.close();
      proxy.closeAllConnections();
      proxy.close();
    }
  });
});

describe.each(['light', 'dark'] as const)('in the %s theme', (colorScheme) => {
  isolated.each([
    ['a wide window', { viewport: { width: 1280, height: 800 } }],
    ['a phone', PHONE],
  ])('managing plugins is accessible and fits on %s', async (_name, context) => {
    stage.publishNpm();
    const { page } = await stage.open({ colorScheme, ...context });
    const check = async (where: string): Promise<void> => {
      expect(await violations(page), where).toEqual([]);
      const tooWide = `[document.documentElement, ...document.querySelectorAll('dialog, .panel')]
        .some((element) => element.scrollWidth > element.clientWidth)`;
      expect(await inPage(page, tooWide), `${where} is too wide`).toBe(false);
    };
    await check('Empty');
    await page.getByRole('main').getByRole('button', { name: 'Install', exact: true }).click();
    await press(page, 'Preview');
    await check('Source, incomplete');
    await press(page, 'Close');
    await previewNpm(page);
    await page.getByText('Publisher not verified').waitFor();
    await check('Review');
    await approveAndInstall(page);
    await check('Installed');
    await press(page, 'Open the plugin');
    await page.getByRole('dialog', { name: 'lantern', exact: true }).waitFor();
    await check('Details');
    await press(page, 'Enable');
    await check('Confirmation');
    await press(page, 'Enable');
    await page.getByText('lantern is enabled').waitFor();
    await page.keyboard.press('Escape');
    await check('Restart required');
  });
});

describe('the keyboard', () => {
  isolated('reaches everything, stays in the dialog and returns to where it was', async () => {
    stage.publishNpm();
    const { page } = await stage.open();
    const install = page.getByRole('main').getByRole('button', { name: 'Install', exact: true });
    await install.focus();
    await page.keyboard.press('Enter');
    const inDialog = "document.activeElement.closest('dialog') !== null";
    expect(await inPage(page, inDialog)).toBe(true);
    // Shortcuts of the page must not work behind the dialog.
    await page.getByLabel('Package').focus();
    await page.keyboard.type('@owner/plugin');
    await page.keyboard.press('Tab');
    await page.keyboard.type('1.0.0');
    await page.keyboard.press('Enter');
    await page.getByText('Publisher not verified').waitFor();
    expect(await inPage(page, inDialog)).toBe(true);
    await page.getByRole('checkbox').focus();
    await page.keyboard.press('Space');
    expect(await page.getByRole('checkbox').isChecked()).toBe(true);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    expect(
      await install.evaluate((element) => element === element.ownerDocument.activeElement),
    ).toBe(true);
  });
});

isolated('checks, downloads and restores managed state in the signed-in safe-mode UI', async () => {
  const data = dataDirectory();
  try {
    const { manager, store } = await data.open();
    await manager.install(installRequest({ id: 'offline-backup' }, 'browser recovery'));
    await manager.enable('offline-backup');
    await store.close();

    const service = await ui.start({
      sources: [],
      env: {
        TRICKSTARR_PLUGIN_MODE: 'managed',
        TRICKSTARR_DATA_DIR: data.root,
        TRICKSTARR_SAFE_MODE: 'true',
      },
    });
    const { page, complaints } = await service.open('/ui/plugins');
    await signIn(page);
    await page.getByText('Safe mode is on', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Check next startup' }).click();
    await page.getByText('Preflight passed', { exact: true }).waitFor();

    const link = page.getByRole('link', { name: 'Download backup' });
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    expect(download.suggestedFilename()).toBe('trickstarr-plugins.backup');
    const buffer = readFileSync(await download.path());
    await page.getByRole('button', { name: 'Migrate lockfile to v2' }).click();
    await page.getByText(/lockfile schema 2/).waitFor();

    writeFileSync(data.lockfile, 'broken');
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByText('the lockfile is not JSON', { exact: false }).waitFor();
    const restore = page.getByRole('button', { name: 'Restore backup' });
    expect(await restore.isDisabled()).toBe(true);
    await page.getByLabel('Backup file').setInputFiles({
      name: download.suggestedFilename(),
      mimeType: 'application/octet-stream',
      buffer,
    });
    expect(await restore.isDisabled()).toBe(true);
    await page.getByRole('checkbox', { name: /I trust the source/ }).check();
    await restore.click();
    await page.getByText('Backup restored', { exact: true }).waitFor();
    await page.getByRole('button', { name: /^offline-backup/ }).waitFor();
    expect(complaints.filter((message) => !message.includes('503'))).toEqual([]);
  } finally {
    await ui.stop();
    data.remove();
  }
});
