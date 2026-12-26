import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createUiHarness, find, inPage, PHONE, signIn } from '../support/browser.js';
import { livePluginLife } from '../support/plugin-life.js';
import { createPluginStage } from '../support/plugins.js';

// The engine of Safari. It has to be installed, so these tests run only where somebody asks for them, as CI does:
// `playwright-core install --with-deps webkit`, then TRICKSTER_TEST_WEBKIT=true. It is not Safari on a real phone.
const wanted = process.env['TRICKSTER_TEST_WEBKIT'] === 'true';

describe.skipIf(!wanted)('in WebKit', async () => {
  if (!wanted) return;
  const ui = await createUiHarness('webkit');
  const stage = await createPluginStage(ui);
  afterEach(async () => {
    await ui.stop();
    stage.reset();
  });
  afterAll(async () => {
    await ui.close();
    await stage.close();
  });

  it('a search leads to an artifact', async () => {
    const { open } = await ui.start();
    const { page, complaints } = await open('/ui/', PHONE);
    await signIn(page);
    await page.getByRole('searchbox', { name: 'Title' }).waitFor();
    await find(page, 'lighthouse');
    await page
      .getByRole('button', { name: /The Paper Lighthouse/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Get the artifact' }).click();
    await page.getByLabel('Magnet link').waitFor();
    expect(complaints).toEqual([]);
  });

  it('the themes differ, so the browser knows how they are written', async () => {
    const { open } = await ui.start();
    const { page } = await open('/ui/', { colorScheme: 'light' });
    const color = () => inPage(page, 'getComputedStyle(document.documentElement).backgroundColor');
    const light = await color();
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await color()).not.toBe(light);
  });

  it('plugins can be managed', () => livePluginLife(stage));
  it('plugins can be managed on a phone', () => livePluginLife(stage, PHONE));
});
