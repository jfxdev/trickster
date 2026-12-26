import type { BrowserContextOptions } from 'playwright-core';
import { expect, it } from 'vitest';
import { type createUiHarness, signIn } from './browser.js';

export function testDiagnostics(
  ui: Awaited<ReturnType<typeof createUiHarness>>,
  context: BrowserContextOptions = {},
): void {
  it('runs diagnostics from the signed-in embedded page', async () => {
    const { open, address } = await ui.start({ network: {} });
    const { page, complaints, requests } = await open('/ui/diagnostics', context);
    await signIn(page);
    const provider = page.getByLabel('Provider', { exact: true });
    await provider.selectOption('commons');
    await page.getByText('Valid and SDK compatible').waitFor();
    await page.getByRole('button', { name: 'Probe health' }).click();
    await page.getByText('Health probe: healthy.').waitFor();
    await page.getByLabel('Title', { exact: true }).fill('lighthouse');
    await page.getByRole('button', { name: 'Run test search' }).click();
    await page.getByText('Results on the test page: 1.').waitFor();
    await page.getByText('search · 1 of 1 succeeded', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Reset circuit' }).click();
    await page.getByText('The circuit was already healthy.').waitFor();

    await provider.selectOption('moody');
    await page.getByRole('button', { name: 'Run test search' }).click();
    await page.getByRole('alert').getByText('RATE_LIMITED').waitFor();
    await page.getByRole('listitem').getByText('RATE_LIMITED').waitFor();
    expect(complaints).toEqual([]);
    expect(requests.every((url) => url.startsWith(`${address}/ui/`))).toBe(true);
  });
}
