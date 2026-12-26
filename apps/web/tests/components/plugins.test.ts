import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  plugin,
  plugins,
  pluginVersion,
  preview,
  problem,
  SIGNED_IN,
  SIGNED_OUT,
  status,
} from '../support/data.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET status': status({ pluginMode: 'managed' }),
    'GET plugins': plugins(),
    'GET v1/providers': { providers: [] },
  });
  await refreshSession();
});
afterEach(async () => {
  vi.useRealTimers();
  await closeAll();
  vi.unstubAllGlobals();
});

const DIGEST = `sha256:${'e'.repeat(64)}`;
const two = [
  pluginVersion('1.0.0'),
  pluginVersion('1.1.0', { artifactSha256: 'd'.repeat(64), manifestSha256: 'f'.repeat(64) }),
];
const row = (page: Page, id: string): HTMLElement => {
  const found = page.all('.row').find((element) => element.textContent.includes(id));
  if (found === undefined) throw new Error(`No row for ${id}`);
  return found;
};
const openPlugin = async (page: Page, id: string): Promise<void> => {
  row(page, id).click();
  await settle();
};
/** The buttons of the dialog, which can have the names of those below it. */
const inDialog = async (page: Page, name: string): Promise<void> => {
  const button = page
    .all('dialog button')
    .find((element) => element.textContent.trim() === name) as HTMLButtonElement | undefined;
  if (button === undefined) throw new Error(`The dialog has no button ${name}`);
  expect(button.disabled).toBe(false);
  button.click();
  await settle();
};
const dialogButton = (page: Page, name: string) =>
  page
    .all('dialog button')
    .find((element) => element.textContent.trim() === name) as HTMLButtonElement;
const approve = async (page: Page): Promise<void> => {
  page.one<HTMLInputElement>('dialog input[type="checkbox"]').click();
  await settle();
};

describe('the list', () => {
  it('shows what the server says about each plugin, and infers nothing', async () => {
    server.routes['GET plugins'] = plugins({
      restartRequired: true,
      removed: [{ id: 'gone', version: '3.0.0', state: 'stopped', activeCalls: 0 }],
      plugins: [
        plugin('one'),
        plugin('two', {
          state: 'version-pending',
          desiredVersion: '1.1.0',
          pendingActivation: true,
          versions: two,
        }),
        plugin('three', { state: 'stopped', enabled: false, pendingActivation: true }),
        plugin('four', { state: 'disabled', enabled: false, activeVersion: null }),
        // Enabled again after it was disabled. It is loaded in the desired version, and still does not serve.
        plugin('five', { state: 'activation-pending', pendingActivation: true }),
      ],
    });
    const page = await openApp('/plugins');
    const textOf = (id: string) => row(page, id).textContent.replaceAll(/\s+/g, ' ');
    expect(textOf('one')).toContain('Running');
    expect(textOf('two')).toContain('Loaded is 1.0.0 →, chosen is 1.1.0');
    expect(textOf('two')).toContain('Changes with a restart');
    expect(textOf('three')).toContain('Stopped, still loaded');
    expect(textOf('three')).not.toMatch(/running/i);
    expect(textOf('four')).toContain('Disabled');
    expect(textOf('five')).toContain('Starts with a restart');
    expect(page.text()).toContain('gone 3.0.0 Stopped, still loaded');
    expect(page.text()).toContain('Trickstarr cannot restart itself.');
    expect(page.text()).toContain('are not sandboxed');
    expect(
      page.all('button').filter((b) => /restart/i.test(b.textContent) && !b.matches('.row')),
    ).toHaveLength(0);
  });

  it.each([
    ['manual', 'Plugins come from the configuration file', 0],
    ['managed', 'has no catalog', 1],
    ['declarative', 'No plugins are declared', 0],
  ] as const)('explains an empty list in %s mode', async (mode, text, installs) => {
    server.routes['GET plugins'] = plugins({ mode });
    const page = await openApp('/plugins');
    expect(page.text()).toContain(text);
    const names = page.all('main button').map(({ textContent }) => textContent.trim());
    expect(names.filter((name) => name === 'Install')).toHaveLength(installs);
  });

  it('keeps what it knows if the store cannot be read, and says so', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const page = await openApp('/plugins');
    server.routes['GET plugins'] = () =>
      json(
        problem('STORE_UNAVAILABLE', 'The plugin store cannot be used', { details: ['corrupt'] }),
        503,
      );
    await page.click('Refresh');
    expect(page.text()).toContain('The plugin store cannot be used.');
    expect(page.text()).toContain('corrupt');
    expect(row(page, 'one').textContent).toContain('Running');
  });

  it('asks again while something is draining, and stops when it is done or left', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [plugin('one', { state: 'draining', enabled: false, activeCalls: 2 })],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    expect(page.text()).toContain('Calls still running: 2');
    const asked = server.to('GET plugins').length;
    server.routes['GET plugins'] = plugins({
      plugins: [plugin('one', { state: 'stopped', enabled: false })],
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(server.to('GET plugins')).toHaveLength(asked + 1);
    expect(row(page, 'one').textContent).toContain('Stopped');
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.to('GET plugins')).toHaveLength(asked + 1);
  });
});

describe('the details of a plugin', () => {
  it('show versions, origin and digests, and never call a matching digest a publisher', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', {
          previousVersion: '1.0.0',
          desiredVersion: '1.1.0',
          activeVersion: '1.1.0',
          versions: [
            pluginVersion('1.1.0', {
              source: {
                type: 'npm',
                registry: 'registry.npmjs.org',
                package: '@scope/one',
                version: '1.1.0',
                integrity: 'sha512-x',
              },
            }),
            pluginVersion('1.0.0', {
              source: {
                type: 'github',
                repository: 'owner/one',
                tag: 'v1',
                asset: 'one.tgz',
                assetSha256: 'd'.repeat(64),
              },
            }),
            pluginVersion('0.9.0', { compatible: false }),
          ],
        }),
      ],
    });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    const [newest, older, oldest] = page
      .all('.panel section[aria-label^="Version"]')
      .map((element) => element.textContent.replaceAll(/\s+/g, ' '));
    expect(newest).toContain('loaded, chosen');
    expect(newest).toContain('@scope/one@1.1.0 from registry.npmjs.org');
    expect(newest).toContain('sha512-x');
    expect(newest).toContain('Publisher Not verified'.replace(' ', ''));
    expect(newest).not.toContain('Remove');
    expect(older).toContain('one.tgz of owner/one v1');
    expect(older).toContain(`sha256:${'d'.repeat(64)}`);
    expect(older).toContain('Use 1.0.0');
    expect(older).not.toContain('Remove 1.0.0');
    expect(oldest).toContain('Does not fit this server');
    expect(page.button('Use 0.9.0').disabled).toBe(true);
    expect(page.button('Remove 0.9.0').disabled).toBe(false);
    expect(page.button('Roll back to 1.0.0').disabled).toBe(false);
  });

  it('offer no rollback without a previous version', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    expect(page.all('button').some((b) => b.textContent.includes('Roll back'))).toBe(false);
  });
});

describe('changing a plugin', () => {
  const start = async (more: Parameters<typeof plugin>[1] = {}): Promise<Page> => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one', more)] });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    return page;
  };

  it('disables it once that is confirmed, after saying that this cannot be taken back', async () => {
    const page = await start();
    await page.click('Disable');
    expect(server.to('POST plugins/one/disable')).toHaveLength(0);
    expect(page.one('dialog').textContent).toContain('does not bring it back before a restart');
    server.routes['POST plugins/one/disable'] = plugins({
      restartRequired: true,
      plugins: [plugin('one', { enabled: false, state: 'stopped', pendingActivation: true })],
    });
    await inDialog(page, 'Disable');
    const [call] = server.to('POST plugins/one/disable');
    expect(new Headers(call?.init.headers).get('x-csrf-token')).toBe('token-1');
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.text()).toContain('one is disabled');
    expect(page.text()).toContain('Restart required');
    expect(page.button('Enable').disabled).toBe(false);
  });

  it('does nothing if that is cancelled, by button or Escape', async () => {
    const page = await start();
    await page.click('Remove');
    await inDialog(page, 'Cancel');
    await page.click('Remove');
    page
      .one('dialog')
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
    // The panel below is still open.
    expect(page.button('Remove').isConnected).toBe(true);
    expect(server.calls.filter(({ init }) => init.method === 'DELETE')).toHaveLength(0);
  });

  it('enables it', async () => {
    const page = await start({ enabled: false, state: 'disabled', activeVersion: null });
    await page.click('Enable');
    expect(page.one('dialog').textContent).toContain('not sandboxed');
    server.routes['POST plugins/one/enable'] = plugins({
      plugins: [plugin('one', { state: 'activation-pending', activeVersion: null })],
    });
    await inDialog(page, 'Enable');
    expect(page.text()).toContain('Starts with a restart');
  });

  it('rolls back to the version that it names', async () => {
    const page = await start({
      desiredVersion: '1.1.0',
      previousVersion: '1.0.0',
      state: 'version-pending',
      versions: two,
    });
    await page.click('Roll back to 1.0.0');
    server.routes['POST plugins/one/rollback'] = plugins({
      plugins: [plugin('one', { versions: two })],
    });
    await inDialog(page, 'Roll back');
    expect(server.to('POST plugins/one/rollback')[0]?.body).toEqual({ version: '1.0.0' });
    expect(page.text()).toContain('one was rolled back');
  });

  it('uses another version only after its digests were approved', async () => {
    const page = await start({ versions: two });
    await page.click('Use 1.1.0');
    expect(page.one('dialog').textContent).toContain('d'.repeat(64));
    expect(dialogButton(page, 'Use this version').disabled).toBe(true);
    await approve(page);
    server.routes['POST plugins/one/update'] = plugins({
      restartRequired: true,
      plugins: [
        plugin('one', { state: 'version-pending', desiredVersion: '1.1.0', versions: two }),
      ],
    });
    await inDialog(page, 'Use this version');
    expect(server.to('POST plugins/one/update')[0]?.body).toEqual({
      version: '1.1.0',
      approval: {
        trusted: true,
        artifactSha256: 'd'.repeat(64),
        manifestSha256: 'f'.repeat(64),
      },
    });
    expect(page.text()).toContain('Changes with a restart');
  });

  it('removes a version, and then everything', async () => {
    const page = await start({ versions: two });
    await page.click('Remove 1.1.0');
    server.routes['DELETE plugins/one/versions/1.1.0'] = plugins({ plugins: [plugin('one')] });
    await inDialog(page, 'Remove');
    expect(page.text()).toContain('Version 1.1.0 of one was removed');

    await page.click('Remove');
    server.routes['DELETE plugins/one'] = plugins({
      restartRequired: true,
      removed: [{ id: 'one', version: '1.0.0', state: 'stopped', activeCalls: 0 }],
    });
    await inDialog(page, 'Remove');
    await settle();
    expect(page.all('.panel')).toHaveLength(0);
    expect(page.text()).toContain('one was removed');
    expect(page.text()).toContain('Removed, but loaded until the restart');
  });

  it('shows why the server refused, and then what is there now', async () => {
    const page = await start({
      previousVersion: '0.9.0',
      versions: [pluginVersion('1.0.0'), pluginVersion('0.9.0')],
    });
    await page.click('Roll back to 0.9.0');
    server.routes['POST plugins/one/rollback'] = () =>
      json(problem('ROLLBACK_UNAVAILABLE', 'There is no such version to go back to'), 409);
    await inDialog(page, 'Roll back');
    expect(page.one('dialog [role="alert"]').textContent).toContain('ROLLBACK_UNAVAILABLE');
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    await inDialog(page, 'Cancel');
    expect(page.all('button').some((b) => b.textContent.includes('Roll back'))).toBe(false);
  });

  it('cannot be left while the server is at work', async () => {
    const page = await start();
    await page.click('Disable');
    const answer = pending();
    server.routes['POST plugins/one/disable'] = () => answer.promise;
    await inDialog(page, 'Disable');
    expect(dialogButton(page, 'Working…').disabled).toBe(true);
    page.one('dialog').dispatchEvent(new Event('cancel', { cancelable: true }));
    await settle();
    expect(page.all('dialog')).toHaveLength(1);
    answer.resolve(json(plugins()));
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
  });

  it('fetches a new token once if another tab has signed in, and signs out if the session is over', async () => {
    const page = await start();
    await page.click('Disable');
    server.routes['GET session'] = { ...SIGNED_IN, csrfToken: 'token-2' };
    server.routes['POST plugins/one/disable'] = ({ init }: { init: RequestInit }) =>
      new Headers(init.headers).get('x-csrf-token') === 'token-2'
        ? json(problem('UNAUTHORIZED', 'Sign in to continue'), 401)
        : json(problem('FORBIDDEN', 'The request carries no valid CSRF token'), 403);
    const before = server.to('POST plugins/one/disable').length;
    server.routes['GET session'] = { ...SIGNED_IN, csrfToken: 'token-2' };
    await inDialog(page, 'Disable');
    expect(server.to('POST plugins/one/disable')).toHaveLength(before + 2);
    server.routes['GET session'] = SIGNED_OUT;
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.one('#password').isConnected).toBe(true);
  });
});

describe('installing', () => {
  const start = async (): Promise<Page> => {
    const page = await openApp('/plugins');
    await page.click('Install');
    return page;
  };
  const fromNpm = async (page: Page): Promise<void> => {
    await page.fill('Package', ' @scope/one ');
    await page.fill('Exact version', '1.0.0');
    await page.submit();
  };

  it('leads from npm over the review to the result', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview();
    await fromNpm(page);
    expect(server.to('POST plugin-previews')[0]?.body).toEqual({
      source: { type: 'npm', package: '@scope/one', version: '1.0.0' },
    });
    const review = page.one('dialog').textContent;
    expect(review).toContain('Integrity verified');
    expect(review).toContain('Publisher not verified');
    expect(review).toContain('Operator approval required');
    expect(review).toContain('inside the Trickstarr process');
    expect(review).toContain('source.example');
    expect(review).toContain(DIGEST);

    expect(dialogButton(page, 'Install').disabled).toBe(true);
    await approve(page);
    server.routes['POST plugin-installations'] = {
      state: plugins({
        plugins: [plugin('one', { state: 'disabled', enabled: false, activeVersion: null })],
      }),
    };
    await inDialog(page, 'Install');
    expect(server.to('POST plugin-installations')[0]?.body).toEqual({
      source: { type: 'npm', package: '@scope/one', version: '1.0.0' },
      approval: { trusted: true, archiveDigest: DIGEST },
    });
    expect(page.one('dialog').textContent).toContain('one 1.0.0 is installed');
    expect(page.one('dialog').textContent).toContain('Open the plugin to enable it.');
    // Nothing is enabled by itself.
    expect(server.calls.some(({ name }) => name.includes('enable'))).toBe(false);
    await inDialog(page, 'Open the plugin');
    expect(page.button('Enable').disabled).toBe(false);
  });

  it('names what is missing, and asks for a file of a release', async () => {
    const page = await start();
    await page.submit();
    expect(page.all('dialog .issue')).toHaveLength(2);
    await page.click('GitHub release');
    expect(page.all('dialog .issue')).toHaveLength(3);
    await page.fill('Repository', 'owner/one');
    await page.fill('Release tag', 'v1.0.0');
    await page.fill('File of the release', 'one.tgz');
    await page.fill('Digest from the author, if you have it', DIGEST);
    server.routes['POST plugin-previews'] = preview({
      integrity: {
        sha256: 'e'.repeat(64),
        sha512: 'x',
        published: 'absent',
        expected: 'verified',
        limitations: ['UPLOADED'],
      },
    });
    await page.submit();
    expect(server.to('POST plugin-previews')[0]?.body).toEqual({
      source: { type: 'github', repository: 'owner/one', tag: 'v1.0.0', asset: 'one.tgz' },
      expectedDigest: DIGEST,
    });
    expect(page.one('dialog').textContent).toContain('the digest that you entered');
  });

  it('sends a file twice and keeps it no longer than that', async () => {
    const page = await start();
    await page.click('File');
    await page.submit();
    expect(page.all('dialog .issue')).toHaveLength(1);
    const file = new File(['archive'], 'one.tgz');
    const input = page.one<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    server.routes['POST plugin-previews/upload'] = preview({
      source: { type: 'local' },
      integrity: {
        sha256: 'e'.repeat(64),
        sha512: 'x',
        published: 'absent',
        expected: 'absent',
        limitations: ['UPLOADED'],
      },
    });
    await page.submit();
    expect(page.one('dialog').textContent).toContain('Integrity not verified');
    await approve(page);
    const install = `POST plugin-installations/upload?archiveDigest=${encodeURIComponent(DIGEST)}&trusted=true`;
    server.routes[install] = { state: plugins({ plugins: [plugin('one')] }) };
    await inDialog(page, 'Install');
    for (const name of ['POST plugin-previews/upload', install]) {
      const [call] = server.to(name);
      expect(call?.init.body).toBe(file);
      expect(new Headers(call?.init.headers).get('content-type')).toBe('application/gzip');
    }
    expect(page.one('dialog').textContent).toContain('is installed');
  });

  it('refuses to go on if the archive is not the expected one', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () =>
      json(problem('DIGEST_MISMATCH', 'The archive is not the expected one'), 422);
    await fromNpm(page);
    const alert = page.one('dialog [role="alert"]').textContent;
    expect(alert).toContain('Do not trust this content');
    expect(page.all('dialog input[type="checkbox"]')).toHaveLength(0);
  });

  it('keeps integrity, publisher and approval apart, and names what was not checked', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview({
      publisher: {
        identity: 'unverified',
        limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
      },
    });
    await fromNpm(page);
    const trust = page.one('[aria-label="Trust"]').textContent;
    expect(trust).toContain('Integrity verified');
    expect(trust).toContain('Publisher not verified');
    expect(trust).toContain('Operator approval required');
    expect(trust).toContain(
      'The registry signature was not checked. An attestation of the build, if there is one, was not checked.',
    );
  });

  it('shows what the manifest says about its maintainers and its end, as text', async () => {
    const page = await start();
    const { plugin: manifest } = preview();
    server.routes['POST plugin-previews'] = preview({
      plugin: {
        ...manifest,
        maintainers: [{ name: '<b>Ada</b>', contact: 'ada@example.invalid' }],
        deprecation: {
          since: '0.9.0',
          message: 'No longer maintained.',
          removalDate: '2027-01-01',
          replacementId: 'other',
        },
      },
    });
    await fromNpm(page);
    const text = page.one('dialog').textContent.replaceAll(/\s+/g, ' ');
    expect(text).toMatch(/Needs SDK ?\^0.2.0 ?Fits this server/);
    expect(text).toContain('<b>Ada</b> (ada@example.invalid)');
    expect(text).toContain('Since 0.9.0. No longer maintained. Support ends on 2027-01-01.');
    expect(text).toContain('Replaced by other.');
    expect(page.all('dialog b')).toHaveLength(0);
  });

  it('shows no review of a plugin that does not fit the server', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () =>
      json(
        problem('SDK_INCOMPATIBLE', 'The plugin cannot be used', { details: ['needs ^9'] }),
        422,
      );
    await fromNpm(page);
    const alert = page.one('dialog [role="alert"]').textContent;
    expect(alert).toContain('The plugin does not fit this server');
    expect(alert).toContain('needs ^9');
    expect(page.one('dialog').textContent).toContain('Step 1 of 3');
  });

  it('asks for a new approval after going back, and after a failed installation keeps the review', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview();
    await fromNpm(page);
    await approve(page);
    server.routes['POST plugin-installations'] = () =>
      json(problem('DIGEST_MISMATCH', 'The archive is not the approved one'), 422);
    await inDialog(page, 'Install');
    expect(page.one('dialog').textContent).toContain('DIGEST_MISMATCH');
    await inDialog(page, 'Back');
    await page.submit();
    expect(page.one<HTMLInputElement>('dialog input[type="checkbox"]').checked).toBe(false);
  });

  it.each([
    ['conflict', 'installed with other content', false],
    ['installed', 'only repairs damaged files', true],
    ['new-version', 'Which one runs does not change', true],
  ] as const)('explains the relation to the store: %s', async (installation, text, installable) => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview({ installation });
    await fromNpm(page);
    expect(page.one('dialog').textContent.replaceAll(/\s+/g, ' ')).toContain(text);
    const actions = page.all('dialog button').map((element) => element.textContent.trim());
    expect(actions.includes('Install')).toBe(installable);
  });

  it('can be stopped while it waits, and stops when the dialog is closed', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () => pending().promise;
    await fromNpm(page);
    await inDialog(page, 'Stop');
    expect(server.to('POST plugin-previews')[0]?.init.signal?.aborted).toBe(true);
    await inDialog(page, 'Preview');
    await page.click('Close');
    expect(server.to('POST plugin-previews')[1]?.init.signal?.aborted).toBe(true);
    expect(page.all('dialog')).toHaveLength(0);
  });

  it('starts from the source of an installed plugin, without guessing a version', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', {
          versions: [
            pluginVersion('1.0.0', {
              source: {
                type: 'npm',
                registry: 'registry.npmjs.org',
                package: '@scope/one',
                version: '1.0.0',
                integrity: 'sha512-x',
              },
            }),
          ],
        }),
      ],
    });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    await page.click('Get another version');
    const values = page.all('dialog input[type="text"]').map((e) => (e as HTMLInputElement).value);
    expect(values).toEqual(['@scope/one', '', '']);
    server.routes['POST plugin-previews'] = preview({
      installation: 'new-version',
      version: '1.1.0',
    });
    await page.fill('Exact version', '1.1.0');
    await page.submit();
    await approve(page);
    server.routes['POST plugin-installations'] = {
      state: plugins({ plugins: [plugin('one', { versions: two })] }),
    };
    await inDialog(page, 'Install');
    expect(page.one('dialog').textContent).toContain('The chosen version is still 1.0.0');
  });
});

describe('recovery', () => {
  it('says that the status is missing, keeps the list usable, and appears after a refresh', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const recovered = server.routes['GET status'];
    server.routes['GET status'] = () => json(problem('UNAVAILABLE', 'Not now'), 503);
    const page = await openApp('/plugins');
    expect(page.text()).toContain('Plugin recovery is unavailable');
    expect(page.text()).toContain('Not now.');
    expect(row(page, 'one').textContent).toContain('Running');
    expect(page.text()).not.toContain('Check next startup');

    server.routes['GET status'] = recovered;
    await page.click('Refresh');
    expect(page.text()).not.toContain('Plugin recovery is unavailable');
    expect(page.text()).toContain('Check next startup');
    expect(server.to('GET plugins')).toHaveLength(2);
  });

  it('shows preflight failures and successful checks', async () => {
    server.routes['GET status'] = status({ safeMode: true, pluginMode: 'managed' });
    server.routes['GET plugins/maintenance/preflight'] = () =>
      json(
        problem('PREFLIGHT_FAILED', 'Plugin management failed', { details: ['SDK mismatch'] }),
        422,
      );
    const page = await openApp('/plugins');
    expect(page.text()).toContain('Safe mode is on');
    expect(page.one('a[download]').getAttribute('href')).toContain('/plugins/maintenance/backup');
    await page.click('Check next startup');
    expect(page.text()).toContain('SDK mismatch');
    server.routes['GET plugins/maintenance/preflight'] = {
      configVersion: 1,
      lockfileVersion: 1,
      migrationAvailable: true,
      backupVersion: 1,
    };
    await page.click('Check next startup');
    expect(page.text()).toContain('Preflight passed');
    expect(page.text()).not.toContain('SDK mismatch');
  });

  it('requires a fresh confirmation for each backup and refreshes the list after restore', async () => {
    server.routes['GET status'] = status({ safeMode: true, pluginMode: 'managed' });
    server.routes['POST plugins/maintenance/restore?trusted=true'] = () =>
      new Response(null, { status: 204 });
    const page = await openApp('/plugins');
    const file = page.one<HTMLInputElement>('input[type="file"]');
    const restore = page.one<HTMLButtonElement>('button[type="submit"]');
    const trust = page.one<HTMLInputElement>('main input[type="checkbox"]');
    const select = (name: string) => {
      Object.defineProperty(file, 'files', {
        configurable: true,
        value: [new File(['bytes'], name)],
      });
      file.dispatchEvent(new Event('change'));
    };
    expect(restore.disabled).toBe(true);
    select('first.backup');
    await settle();
    trust.click();
    await settle();
    expect(restore.disabled).toBe(false);
    select('second.backup');
    await settle();
    expect(restore.disabled).toBe(true);
    trust.click();
    await settle();
    const previous = server.to('GET plugins').length;
    await page.click('Restore backup');
    expect(page.text()).toContain('Backup restored');
    expect(server.to('GET plugins')).toHaveLength(previous + 1);
  });
});
