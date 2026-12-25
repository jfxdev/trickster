import axe, { type AxeResults } from 'axe-core';
import type { Page } from 'playwright-core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createUiHarness, find, inPage, PHONE, signIn } from '../support/browser.js';

const ui = await createUiHarness();
afterEach(() => ui.stop());
afterAll(() => ui.close());

const PAGES = ['Discover', 'Overview', 'Providers', 'Plugins', 'Diagnostics'];

/** Everything that axe-core finds, as short lines. */
async function violations(page: Page): Promise<string[]> {
  // As a script of the browser and not of the page, whose policy would rightly refuse it.
  await inPage(page, axe.source);
  const { violations: found } = await inPage<AxeResults>(page, 'axe.run(document)');
  return found.flatMap(({ id, nodes }) =>
    nodes.map((node) => `${id}: ${node.target.join(' ')} ${node.failureSummary ?? ''}`),
  );
}

const overflows = (page: Page) =>
  inPage<boolean>(
    page,
    'document.documentElement.scrollWidth > document.documentElement.clientWidth',
  );

describe.each(['light', 'dark'] as const)('in the %s theme', (colorScheme) => {
  it.each([
    ['a wide window', { viewport: { width: 1280, height: 800 } }],
    ['a phone', PHONE],
  ])('is accessible and fits on %s', async (_name, context) => {
    const { open } = await ui.start();
    const { page, complaints } = await open('/ui/', { colorScheme, ...context });
    const check = async (where: string): Promise<void> => {
      expect(await violations(page), where).toEqual([]);
      expect(await overflows(page), `${where} is too wide`).toBe(false);
    };

    await page.getByLabel('Password').waitFor();
    await check('Sign in');
    await signIn(page, 'wrong password');
    await page.getByRole('alert').waitFor();
    await check('Sign in, refused');
    await signIn(page);

    await page.getByRole('searchbox').waitFor();
    for (const name of PAGES) {
      await page.getByRole('link', { name, exact: true }).click();
      await page.getByRole('heading', { level: 1, name }).waitFor();
      await page.getByText('Asking the server').first().waitFor({ state: 'hidden' });
      await check(name);
    }

    await page.getByRole('link', { name: 'Discover', exact: true }).click();
    await page.getByRole('button', { name: 'Filters' }).click();
    await find(page, 'lighthouse');
    await page.getByRole('list', { name: 'Results' }).waitFor();
    await check('Results');
    await page
      .getByRole('button', { name: /The Paper Lighthouse/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Get the artifact' }).click();
    await page.getByLabel('Magnet link').waitFor();
    await check('Details');
    expect(complaints.filter((text) => !text.includes('401'))).toEqual([]);
  });
});
