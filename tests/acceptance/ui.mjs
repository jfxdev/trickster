/**
 * The embedded web UI in a real browser, against the production container and through the reverse proxy with TLS. The
 * browsers come from the image of Playwright. Its WebKit is the engine of Safari on Linux, not Safari on a device.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildPlugin } from './plugins.mjs';
import { PUBLIC_HOST, until } from './world.mjs';

const PLAYWRIGHT =
  'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199';
const fromServer = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const fromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const axe = readFileSync(fromWeb.resolve('axe-core'), 'utf8');

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const PAGES = ['Discover', 'Overview', 'Providers', 'Plugins', 'Diagnostics'];
/** WebKit says so on a reload. It is about shared memory, which nothing here uses. */
const NOT_ISOLATED = 'This document is not cross-origin isolated';

export const acceptUi = (engine) =>
  async function ui({ world, check, project }) {
    const origin = `https://${PUBLIC_HOST}`;
    const playwright = dirname(fromServer.resolve('playwright-core/package.json'));
    const address = world.add('browser', 50, {
      image: PLAYWRIGHT,
      command: ['node', '/playwright/cli.js', 'run-server', '--host', '0.0.0.0', '--port', '3000'],
      volumes: [`${playwright}:/playwright:ro`],
      extra_hosts: [`${PUBLIC_HOST}:${world.at.proxy}`],
      ipc: 'host',
      restart: 'no',
    });
    const { [engine]: type } = fromServer('playwright-core');
    const browser = await until(
      'the browser',
      () => type.connect(`ws://${address}:3000/`).catch(() => undefined),
      { everyMs: 300 },
    );

    try {
      const versions = ['1.0.0', '1.1.0'].map((version) =>
        buildPlugin(project, { id: 'paper', version }),
      );
      const managed = {
        settings: {
          providers: { paper: {} },
          scraper: { requestsPerSecond: 10, burst: 20 },
        },
        environment: { TRICKSTARR_PLUGIN_MODE: 'managed' },
      };
      const safe = {
        ...managed,
        environment: { ...managed.environment, TRICKSTARR_SAFE_MODE: 'true' },
      };
      world.configure(managed);
      await world.start();

      const complaints = [];
      let isRestarting = false;
      /** Browsers report every refused request themselves. Without a session, or while no server runs, some must be. */
      const isExpected = (text, url) =>
        (/\b401\b/.test(text) && url.startsWith(`${origin}/ui/api/`)) ||
        (/\b50[24]\b/.test(text) && isRestarting);
      const restartServer = async (between = () => {}) => {
        isRestarting = true;
        await world.stop();
        between();
        await world.start();
        // What the browser has said until now arrives a little later.
        await sleep(500);
        isRestarting = false;
      };
      const foreign = [];
      async function open(path, options = {}) {
        const context = await browser.newContext({
          // The certificate is of the test's own authority, which this browser does not know.
          ...{ ignoreHTTPSErrors: true, reducedMotion: 'reduce' },
          ...options,
        });
        context.setDefaultTimeout(8000);
        const page = await context.newPage();
        page.on('console', (message) => {
          const text = message.text();
          if (!['error', 'warning'].includes(message.type()) || text.startsWith(NOT_ISOLATED))
            return;
          if (!isExpected(text, message.location().url)) complaints.push(text);
        });
        page.on('pageerror', (error) => complaints.push(error.message));
        page.on('request', (request) => {
          if (!request.url().startsWith(`${origin}/ui/`)) foreign.push(request.url());
        });
        await page.goto(`${origin}${path}`);
        return page;
      }
      const signIn = async (page, password = world.secrets.password) => {
        await page.getByLabel('Password').fill(password);
        await page.getByRole('button', { name: 'Sign in' }).click();
      };
      const find = async (page, title) => {
        await page.getByRole('searchbox', { name: 'Title' }).fill(title);
        await page.keyboard.press('Enter');
      };
      const front = (page) =>
        page.locator('dialog[open], body:not(:has(dialog[open])) [role="dialog"]');
      const press = (page, name) => front(page).getByRole('button', { name, exact: true }).click();
      const heading = (page, name) => page.getByRole('heading', { level: 1, name }).waitFor();
      const restart = async (page, name = 'Plugins') => {
        await restartServer();
        await page.goto(`${origin}/ui/${name.toLowerCase()}`);
        await signIn(page);
        await heading(page, name);
      };
      const stateIn = (page, state) =>
        page.getByRole('list', { name: 'Installed plugins' }).getByText(state, { exact: true });
      const panel = (page) => ({
        dialog: page.getByRole('dialog', { name: 'paper', exact: true }),
        open: () => page.getByRole('button', { name: /^paper/ }).click(),
        close: async () => {
          await page.keyboard.press('Escape');
          await page
            .getByRole('dialog', { name: 'paper', exact: true })
            .waitFor({ state: 'hidden' });
        },
      });
      const upload = async (page, { archive }) => {
        await front(page).getByRole('radio', { name: 'File' }).check();
        const file = { name: 'paper.tgz', mimeType: 'application/gzip', buffer: archive };
        await front(page).getByLabel('Plugin archive').setInputFiles(file);
        await press(page, 'Preview');
        await page.getByText('Publisher not verified').waitFor();
        const install = front(page).getByRole('button', { name: 'Install', exact: true });
        assert.equal(await install.isDisabled(), true, 'it can be installed without approval');
        await front(page).getByRole('checkbox').check();
        await install.click();
        await front(page).getByText('is installed').waitFor();
      };
      /** Nothing in a page may move, be too wide or be out of reach for assistive technology. */
      const inspect = async (page, where) => {
        await page.evaluate(axe);
        const { violations } = await page.evaluate('axe.run(document)');
        const found = violations.flatMap(({ id, nodes }) =>
          nodes.map(({ target }) => `${id} ${target}`),
        );
        assert.deepEqual(found, [], where);
        const wide = 'document.documentElement.scrollWidth > document.documentElement.clientWidth';
        assert.equal(await page.evaluate(wide), false, `${where} is too wide`);
      };

      let page;
      await check(
        'signs in with the keyboard, after a wrong password, and keeps the session',
        async () => {
          page = await open('/ui/plugins', DESKTOP);
          await signIn(page, 'a wrong password');
          await page.getByRole('alert').waitFor();
          await page.getByLabel('Password').focus();
          await page.keyboard.press('ControlOrMeta+a');
          await page.keyboard.type(world.secrets.password);
          await page.keyboard.press('Enter');
          await heading(page, 'Plugins');
          await page.reload();
          await heading(page, 'Plugins');
          assert.equal(await page.evaluate('document.cookie'), '');
          assert.equal(await page.evaluate('localStorage.length'), 0);
          const [cookie] = await page.context().cookies(`${origin}/ui/api/session`);
          assert.deepEqual(
            [cookie.secure, cookie.httpOnly, cookie.sameSite, cookie.path],
            [true, true, 'Strict', '/ui/api'],
          );
          return { browser: browser.version() };
        },
      );
      await check(
        'previews, approves and installs a plugin, enables it and asks for a restart',
        async () => {
          await page.getByText('No plugin is installed.').waitFor();
          await page
            .getByRole('main')
            .getByRole('button', { name: 'Install', exact: true })
            .click();
          await upload(page, versions[0]);
          await press(page, 'Open the plugin');
          await press(page, 'Enable');
          await page.getByText('not sandboxed').last().waitFor();
          await press(page, 'Enable');
          await panel(page).dialog.getByText('Starts with a restart').waitFor();
          await panel(page).close();
          await page.getByRole('main').getByText('Restart required').waitFor();
          await restart(page);
          await stateIn(page, 'Running').waitFor();
        },
      );
      await check(
        'searches, turns pages and gets torrent metadata and a magnet link, by keyboard',
        async () => {
          await page.getByRole('link', { name: 'Discover', exact: true }).click();
          await page.getByRole('searchbox', { name: 'Title' }).waitFor();
          await find(page, 'paper lighthouse');
          const list = page.getByRole('list', { name: 'Results' });
          await list.waitFor();
          const next = page.getByRole('button', { name: 'Next' });
          const seen = new Set();
          let pages = 0;
          let isLast = false;
          while (!isLast) {
            for (const text of await list.getByRole('button').allInnerTexts()) {
              for (const name of text.match(/film-\d+/g) ?? []) seen.add(name);
            }
            pages += 1;
            isLast = !(await next.isEnabled());
            if (!isLast) {
              await next.click();
              await page.locator('.results[aria-busy="false"]').waitFor();
            }
          }
          assert.equal(seen.size, 100, `${seen.size} releases on ${pages} pages`);
          await find(page, 'paper lighthouse');
          await page.getByText('Page 1').or(list).first().waitFor();
          const results = {};
          for (const [name, label] of [
            ['film-1', 'torrent'],
            ['film-5', 'magnet'],
          ]) {
            const row = list.getByRole('button', { name: new RegExp(`${name}(?!\\d)`) }).first();
            await row.focus();
            await page.keyboard.press('Enter');
            const details = page.getByRole('dialog', { name: new RegExp(name) });
            await details.waitFor();
            await details.getByRole('button', { name: 'Get the artifact' }).focus();
            await page.keyboard.press('Enter');
            if (label === 'magnet') {
              results.magnet = (await details.getByLabel('Magnet link').inputValue()).slice(0, 20);
              assert.match(results.magnet, /^magnet:\?xt=urn:btih/);
            } else {
              const save = details
                .getByRole('button', { name: /save|download/i })
                .or(details.getByRole('link', { name: /save|download/i }));
              const [download] = await Promise.all([
                page.waitForEvent('download'),
                save.first().click(),
              ]);
              results.torrent = download.suggestedFilename();
              assert.match(results.torrent, /\.torrent$/);
            }
            await page.keyboard.press('Escape');
            await details.waitFor({ state: 'hidden' });
            assert.equal(await row.evaluate((element) => element.matches(':focus')), true);
          }
          return { pages, ...results };
        },
      );
      await check('shows provider health and runs diagnostics', async () => {
        await page.getByRole('link', { name: 'Diagnostics', exact: true }).click();
        await page.getByLabel('Provider', { exact: true }).selectOption('paper');
        await page.getByText('Valid and SDK compatible').waitFor();
        await page.getByRole('button', { name: 'Probe health' }).click();
        await page.getByText('Health: healthy.').waitFor();
        await page.getByLabel('Title', { exact: true }).fill('paper');
        await page.getByRole('button', { name: 'Run test search' }).click();
        await page.getByText(/Test results: \d+\./).waitFor();
      });

      let phone;
      await check('on a phone: updates, rolls back and removes a version', async () => {
        phone = await open('/ui/plugins', PHONE);
        await signIn(phone);
        await heading(phone, 'Plugins');
        const details = panel(phone);
        await details.open();
        await press(phone, 'Get another version');
        await upload(phone, versions[1]);
        await press(phone, 'Open the plugin');
        await press(phone, 'Use 1.1.0');
        const use = phone.getByRole('button', { name: 'Use this version' });
        assert.equal(await use.isDisabled(), true);
        await phone.getByRole('checkbox').check();
        await use.click();
        await details.dialog.getByText('Changes with a restart').waitFor();
        await details.close();
        await restart(phone);
        await phone.getByRole('button', { name: /^paper.*1\.1\.0.*Running/ }).waitFor();
        await details.open();
        await press(phone, 'Roll back to 1.0.0');
        await press(phone, 'Roll back');
        await details.dialog.getByText('Changes with a restart').waitFor();
        await details.close();
        await restart(phone);
        await phone.getByRole('button', { name: /^paper.*1\.0\.0.*Running/ }).waitFor();
        await details.open();
        await press(phone, 'Remove 1.1.0');
        await press(phone, 'Remove');
        await phone.getByText('Version 1.1.0 of paper was removed').waitFor();
        await details.close();
      });

      for (const colorScheme of ['light', 'dark']) {
        for (const [name, shape] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
          await check(`every page is accessible and fits: ${colorScheme}, ${name}`, async () => {
            const visitor = await open('/ui/', { colorScheme, ...shape });
            await visitor.getByLabel('Password').waitFor();
            await inspect(visitor, 'Sign in');
            await signIn(visitor);
            await visitor.getByRole('searchbox').waitFor();
            for (const title of PAGES) {
              await visitor.getByRole('link', { name: title, exact: true }).click();
              await heading(visitor, title);
              await visitor.getByText('Asking the server').first().waitFor({ state: 'hidden' });
              await inspect(visitor, title);
            }
            await visitor.getByRole('link', { name: 'Discover', exact: true }).click();
            await find(visitor, 'paper');
            await visitor.getByRole('list', { name: 'Results' }).waitFor();
            await inspect(visitor, 'Results');
            await visitor
              .getByRole('list', { name: 'Results' })
              .getByRole('button')
              .first()
              .click();
            await visitor.getByRole('button', { name: 'Get the artifact' }).waitFor();
            await inspect(visitor, 'Details');
            await visitor.context().close();
          });
        }
      }
      await check(
        'follows the theme of the system, keeps a chosen one, and does not move',
        async () => {
          const visitor = await open('/ui/', { colorScheme: 'light' });
          const color = () =>
            visitor.evaluate('getComputedStyle(document.documentElement).backgroundColor');
          await signIn(visitor);
          await visitor.getByRole('searchbox').waitFor();
          const light = await color();
          await visitor.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
          const dark = await color();
          assert.notEqual(light, dark);
          await visitor.getByRole('button', { name: 'Theme: system. Change to light' }).click();
          assert.equal(await color(), light);
          await visitor.reload();
          await visitor.getByRole('button', { name: 'Theme: light. Change to dark' }).waitFor();
          assert.equal(await color(), light);
          const moving = `[...document.querySelectorAll('*')].filter((element) => {
        const { transitionDuration, animationName } = getComputedStyle(element);
        return parseFloat(transitionDuration) > 0.001 || animationName !== 'none';
      }).length`;
          assert.equal(await visitor.evaluate(moving), 0);
          await visitor.context().close();
          return { light, dark };
        },
      );

      let backup;
      await check('safe mode: says so, checks the next start and gives a backup', async () => {
        world.configure(safe);
        await restart(page);
        await page.getByText('Safe mode is on').first().waitFor();
        await page.getByRole('button', { name: 'Check next startup' }).click();
        await page.getByText('Preflight passed').waitFor();
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          page.getByRole('link', { name: 'Download backup' }).click(),
        ]);
        const target = join(world.directory, `ui-${engine}.backup`);
        await download.saveAs(target);
        backup = readFileSync(target);
        assert.ok(backup.length > 1000);
        await inspect(page, 'Plugin recovery');
        return { bytes: backup.length };
      });
      await check(
        'safe mode: restores the backup after a removal, and migrates the lockfile',
        async () => {
          await panel(page).open();
          await panel(page).dialog.getByRole('button', { name: 'Remove', exact: true }).click();
          await press(page, 'Remove');
          await page.getByText('No plugin is installed.').waitFor();
          const file = {
            name: 'plugins.backup',
            mimeType: 'application/octet-stream',
            buffer: backup,
          };
          await page.getByLabel('Backup file').setInputFiles(file);
          const button = page.getByRole('button', { name: 'Restore backup' });
          assert.equal(await button.isDisabled(), true, 'without approval');
          await page.getByRole('checkbox', { name: /I trust the source/ }).check();
          await button.click();
          await page.getByText('Backup restored').waitFor();
          await page.getByRole('button', { name: 'Check next startup' }).click();
          await page.getByRole('button', { name: 'Migrate lockfile to v2' }).click();
          await page.getByText('lockfile schema 2').waitFor();
          world.configure(managed);
          await restart(page);
          await stateIn(page, 'Running').waitFor();
        },
      );
      await check('disables and removes the plugin', async () => {
        await panel(page).open();
        await press(page, 'Disable');
        await press(page, 'Disable');
        await panel(page).dialog.getByText('Stopped, still loaded').waitFor();
        await panel(page).dialog.getByRole('button', { name: 'Remove', exact: true }).click();
        await press(page, 'Remove');
        await page.getByText('Removed, but loaded until the restart').waitFor();
        await restart(page);
        await page.getByText('No plugin is installed.').waitFor();
      });
      await check('a plugin of manual mode is shown without actions', async () => {
        world.configure({ settings: world.manual([versions[0]]), environment: {} });
        await restart(page);
        for (const name of ['Install', 'Enable', 'Disable', 'Remove', 'Get another version']) {
          assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
        }
        await page.getByRole('link', { name: 'Providers', exact: true }).click();
        await page.getByRole('heading', { name: 'paper' }).waitFor();
      });
      await check(
        'a declared plugin is shown with its digests, but cannot be changed',
        async () => {
          const [plugin] = versions;
          writeFileSync(join(world.directory, 'bundles/paper.tgz'), plugin.archive);
          const {
            id,
            version,
            manifestSha256,
            artifactSha256,
            archiveSha256: archiveDigest,
          } = plugin;
          const pins = { manifestSha256, artifactSha256, archiveDigest };
          const source = { type: 'local', path: 'paper.tgz' };
          const desired = [{ id, version, enabled: true, trusted: true, ...pins, source }];
          const plugins = { mode: 'declarative', bundleDirectory: '/bundles', desired };
          world.configure({ settings: { plugins, providers: { paper: {} } }, environment: {} });
          await restartServer(() => world.wipe());
          await page.goto(`${origin}/ui/plugins`);
          await signIn(page);
          await page
            .getByText('Edit the plugin declaration and restart the server to apply changes.')
            .waitFor();
          await panel(page).open();
          await panel(page).dialog.getByText(artifactSha256).waitFor();
          const actions = /^(install|enable|disable|remove.*|roll back.*|get another version)$/i;
          assert.equal(await page.getByRole('button', { name: actions }).count(), 0);
          await panel(page).close();
        },
      );
      await check('signing out ends the session in every tab', async () => {
        const tab = await page.context().newPage();
        await tab.goto(`${origin}/ui/overview`);
        await tab.getByRole('button', { name: 'Sign out' }).click();
        await tab.getByLabel('Password').waitFor();
        await page.getByRole('link', { name: 'Overview', exact: true }).click();
        await page.getByLabel('Password').waitFor();
      });
      await check('no page complained, and none asked for anything but the UI', () => {
        assert.deepEqual(complaints, []);
        assert.deepEqual(foreign, []);
      });
    } finally {
      await browser.close();
    }
  };
