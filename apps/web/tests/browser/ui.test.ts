import type { Page } from 'playwright-core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createUiHarness, find, inPage, PHONE, signIn } from '../support/browser.js';
import { testDiagnostics } from '../support/diagnostics.js';
import { MARKUP } from '../support/sources.js';

// The compiled application, served by the real server, in a real browser. What needs neither layout nor the
// content security policy is tested faster in tests/components.

const ui = await createUiHarness();
afterEach(() => ui.stop());
afterAll(() => ui.close());

testDiagnostics(ui);

describe('the whole way', () => {
  it('leads from the password to the artifact, with nothing but the keyboard', async () => {
    const { open, address, logs } = await ui.start();
    const { page, complaints, requests } = await open();

    await page.getByLabel('Password').waitFor();
    await page.keyboard.type('correct horse battery staple');
    await page.keyboard.press('Enter');

    await page.getByRole('searchbox', { name: 'Title' }).waitFor();
    await page.keyboard.type('lighthouse');
    await page.keyboard.press('Enter');
    const list = page.getByRole('list', { name: 'Results' });
    await list.waitFor();

    await page.keyboard.press('Tab');
    await page.keyboard.press('j');
    await page.keyboard.press('Tab');
    const first = list.getByRole('button').first();
    await first.focus();
    await page.keyboard.press('Enter');
    const panel = page.getByRole('dialog', { name: 'The Paper Lighthouse' });
    await panel.waitFor();

    // The focus is in the panel and does not leave it.
    for (let step = 0; step < 8; step += 1) {
      expect(await inPage(page, "document.activeElement.closest('[role=dialog]') !== null")).toBe(
        true,
      );
      await page.keyboard.press('Tab');
    }
    await panel.getByRole('button', { name: 'Get the artifact' }).focus();
    await page.keyboard.press('Enter');
    const magnet = panel.getByLabel('Magnet link');
    await magnet.waitFor();
    expect(await magnet.inputValue()).toMatch(/^magnet:\?xt=urn:btih:a{40}/);

    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    expect(await first.evaluate((element) => element === element.ownerDocument.activeElement)).toBe(
      true,
    );

    expect(complaints).toEqual([]);
    expect(requests.filter((url) => !url.startsWith(`${address}/ui/`))).toEqual([]);
    expect(logs.text()).not.toContain('correct horse');
  });

  it('turns pages, shows partial results and explains empty ones', async () => {
    const { open } = await ui.start();
    const { page, complaints } = await open();
    await signIn(page);
    await find(page, 'lighthouse');
    await page.getByText('Partial results.').waitFor();
    await page.getByText('(RATE_LIMITED)').waitFor();
    const next = page.getByRole('button', { name: 'Next' });
    while (await next.isEnabled()) {
      await next.click();
      await page.locator('.results[aria-busy="false"]').waitFor();
    }
    expect(await page.getByText(/^Page [2-9]$/).count()).toBe(1);

    await find(page, 'nothing');
    await page.getByText('Nothing up this sleeve.').waitFor();
    await page.getByText('The next page asks them again.').waitFor();
    expect(complaints).toEqual([]);
  });

  it('shows markup in metadata as text', async () => {
    const { open } = await ui.start();
    const { page, complaints } = await open();
    await signIn(page);
    await find(page, 'lighthouse');
    const next = page.getByRole('button', { name: 'Next' });
    const row = page.getByRole('button', { name: MARKUP });
    await page.getByRole('list', { name: 'Results' }).waitFor();
    while ((await row.count()) === 0 && (await next.isEnabled())) {
      await next.click();
      await page.locator('.results[aria-busy="false"]').waitFor();
    }
    await row.click();
    await page.getByRole('heading', { name: MARKUP }).waitFor();
    expect(complaints).toEqual([]);
  });
});

describe('the session in a browser', () => {
  it('survives a reload, and is out of reach for scripts and other paths', async () => {
    const { open, address } = await ui.start();
    const { page } = await open('/ui/providers');
    await signIn(page);
    await page.getByRole('heading', { name: 'archive' }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    expect(await inPage(page, 'document.cookie')).toBe('');
    expect(await inPage(page, 'localStorage.length')).toBe(0);
    // The router remembers how far each page was scrolled, and nothing else.
    const kept = await inPage<string[]>(page, 'Object.values({ ...sessionStorage })');
    expect(kept).toEqual(['{}']);
    const [cookie] = await page.context().cookies(`${address}/ui/api/session`);
    expect(cookie).toMatchObject({ path: '/ui/api', httpOnly: true, sameSite: 'Strict' });
    expect(await page.context().cookies(`${address}/api/v1/providers`)).toEqual([]);
  });

  it('is shared by tabs, and ends in all of them', async () => {
    const { open, address } = await ui.start();
    const { page } = await open('/ui/overview');
    await signIn(page);
    await page.getByText('Accepting work').waitFor();
    const other = await page.context().newPage();
    await other.goto(`${address}/ui/overview`);
    await other.getByText('Accepting work').waitFor();
    await other.getByRole('button', { name: 'Sign out' }).click();
    await other.getByLabel('Password').waitFor();

    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByLabel('Password').waitFor();
  });

  it('cannot be used by another site', async () => {
    const { open, address } = await ui.start();
    const { page } = await open('/ui/overview');
    await signIn(page);
    await page.getByText('Accepting work').waitFor();
    // Another name for the same server is another site for the browser.
    const foreign = await page.context().newPage();
    await foreign.goto(address.replace('127.0.0.1', 'localhost').replace('0.0.0.0', 'localhost'));
    const result = await foreign.evaluate(
      `fetch('${address}/ui/api/session', { credentials: 'include' }).then(() => 'read', () => 'refused')`,
    );
    expect(result).toBe('refused');
  });
});

describe('content security policy', () => {
  it('stops injected scripts, styles and foreign files', async () => {
    const { open } = await ui.start();
    const { page } = await open();
    await page.getByLabel('Password').waitFor();
    // Only what passes the policy gets here.
    const sent: string[] = [];
    await page.context().route('https://elsewhere.example/**', async (route) => {
      sent.push(route.request().url());
      await route.abort();
    });
    const outcome = await inPage<string[]>(
      page,
      `(async () => {
        const blocked = [];
        document.addEventListener('securitypolicyviolation', (event) => blocked.push(event.effectiveDirective));
        const image = new Image();
        image.src = 'https://elsewhere.example/a.png';
        document.body.append(image);
        const style = document.createElement('style');
        style.textContent = 'body { display: none }';
        document.head.append(style);
        try { document.body.innerHTML = '<p>'; } catch { blocked.push('trusted types'); }
        await fetch('https://elsewhere.example/').catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return blocked;
      })()`,
    );
    expect(outcome).toEqual(
      expect.arrayContaining(['img-src', 'style-src-elem', 'trusted types', 'connect-src']),
    );
    expect(sent).toEqual([]);
  });
});

describe('theme', () => {
  const background = (page: Page) =>
    inPage<string>(page, 'getComputedStyle(document.documentElement).backgroundColor');
  const lightness = (color: string) => Math.max(...(color.match(/[\d.]+/g) ?? []).map(Number));

  it('follows the system until one is chosen, which a reload keeps', async () => {
    const { open } = await ui.start();
    const { page } = await open('/ui/', { colorScheme: 'light' });
    await signIn(page);
    await page.getByRole('searchbox').waitFor();
    const light = await background(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    const dark = await background(page);
    expect(lightness(light)).toBeGreaterThan(lightness(dark));

    await page.getByRole('button', { name: 'Theme: system. Change to light' }).click();
    expect(await background(page)).toBe(light);
    await page.reload();
    await page.getByRole('button', { name: 'Theme: light. Change to dark' }).waitFor();
    expect(await background(page)).toBe(light);
  });
});

describe('layout', () => {
  it('has the pages at the bottom of a phone, large enough to touch', async () => {
    const { open } = await ui.start();
    const { page } = await open('/ui/', PHONE);
    await signIn(page);
    const pages = page.getByRole('navigation', { name: 'Pages' });
    await pages.waitFor();
    const box = await pages.boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(740);
    for (const link of await pages.getByRole('link').all()) {
      const size = await link.boundingBox();
      expect(size?.height).toBeGreaterThanOrEqual(44);
      expect(size?.width).toBeGreaterThanOrEqual(44);
    }
    // Phones would cover the page with their keyboard.
    expect(await inPage(page, 'document.activeElement.tagName')).toBe('MAIN');
  });

  it('respects a wish for less motion', async () => {
    const { open } = await ui.start();
    const { page } = await open();
    await page.getByLabel('Password').waitFor();
    const moving = await inPage<number>(
      page,
      `[...document.querySelectorAll('*')].filter((element) => {
        const { transitionDuration, animationName } = getComputedStyle(element);
        return parseFloat(transitionDuration) > 0.001 || animationName !== 'none';
      }).length`,
    );
    expect(moving).toBe(0);
  });

  it('skips the navigation without leaving the page', async () => {
    const { open } = await ui.start();
    const { page, complaints } = await open('/ui/overview');
    await signIn(page);
    await page.getByText('Accepting work').waitFor();
    await page.reload();
    await page.getByText('Accepting work').waitFor();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('button', { name: 'Skip to content' });
    expect((await skip.boundingBox())?.y).toBeGreaterThanOrEqual(0);
    await page.keyboard.press('Enter');
    expect(await inPage(page, 'document.activeElement.tagName')).toBe('MAIN');
    expect(new URL(page.url()).pathname).toBe('/ui/overview');
    expect(complaints).toEqual([]);
  });
});
