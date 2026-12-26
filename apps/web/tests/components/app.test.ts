import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGNED_IN, SIGNED_OUT, plugins, problem, provider, status } from '../support/data.js';
import { closeAll, openApp, refreshSession, settle } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

const ROUTES = {
  'GET session': SIGNED_IN,
  'GET status': status(),
  'GET v1/providers': [],
  'GET plugins': plugins(),
};
let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({ ...ROUTES, 'GET v1/providers': { providers: [provider('archive')] } });
  await refreshSession();
});
afterEach(async () => {
  await closeAll();
  vi.unstubAllGlobals();
});

describe('session', () => {
  beforeEach(async () => {
    server.routes['GET session'] = SIGNED_OUT;
    await refreshSession();
  });

  it('asks for the password first, and then shows the page that was wanted', async () => {
    const page = await openApp('/providers');
    expect(page.router.currentRoute.value.path).toBe('/sign-in');
    expect(document.title).toBe('Sign in · trickstarr.');
    expect(page.all('nav')).toHaveLength(0);
    expect(server.to('GET v1/providers')).toHaveLength(0);

    server.routes['POST session'] = SIGNED_IN;
    await page.fill('Password', 'the password');
    await page.submit();
    expect(server.to('POST session').map(({ body }) => body)).toEqual([
      { password: 'the password' },
    ]);
    expect(page.router.currentRoute.value.path).toBe('/providers');
    expect(page.text()).toContain('archive');
    expect(page.router.currentRoute.value.fullPath).not.toContain('?');
  });

  it('never stores the password', async () => {
    const page = await openApp();
    server.routes['POST session'] = SIGNED_IN;
    await page.fill('Password', 'the password');
    await page.submit();
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('the password');
    expect(document.documentElement.outerHTML).not.toContain('the password');
  });

  it('says that the password is wrong, and empties the field', async () => {
    const page = await openApp();
    server.routes['POST session'] = () => json(problem('UNAUTHORIZED', 'Wrong password'), 401);
    await page.fill('Password', 'wrong');
    await page.submit();
    expect(page.one('[role="alert"]').textContent).toContain('Wrong password');
    const field = page.one<HTMLInputElement>('#password');
    expect(field.value).toBe('');
    expect(document.activeElement).toBe(field);
  });

  it('says for how long to wait', async () => {
    const page = await openApp();
    const body = problem('TOO_MANY_REQUESTS', 'Too many failed attempts', { retryAfterMs: 30_000 });
    server.routes['POST session'] = () => json(body, 429);
    await page.fill('Password', 'wrong');
    await page.submit();
    expect(page.text()).toContain('Try again in 30 s.');
  });

  it('sends nothing without a password, and only once with one', async () => {
    const page = await openApp();
    await page.submit();
    expect(server.to('POST session')).toHaveLength(0);
    const answer = pending();
    server.routes['POST session'] = () => answer.promise;
    await page.fill('Password', 'the password');
    await page.submit();
    await page.submit();
    expect(page.button('Signing in…').disabled).toBe(true);
    answer.resolve(json(SIGNED_IN));
    await settle();
    expect(server.to('POST session')).toHaveLength(1);
  });
});

describe('signed in', () => {
  it('has no use for the sign-in page', async () => {
    const page = await openApp('/sign-in');
    expect(page.router.currentRoute.value.path).toBe('/');
  });

  it('signs out', async () => {
    const page = await openApp('/overview');
    server.routes['DELETE session'] = () => new Response(null, { status: 204 });
    await page.click('Sign out');
    expect(page.router.currentRoute.value.path).toBe('/sign-in');
  });

  it('counts as signed out if the server has forgotten the session', async () => {
    const page = await openApp('/overview');
    server.routes['DELETE session'] = () => json(problem('UNAUTHORIZED', 'Sign in'), 401);
    await page.click('Sign out');
    expect(page.router.currentRoute.value.path).toBe('/sign-in');
  });

  it('says so if signing out did not work', async () => {
    const page = await openApp('/overview');
    server.routes['DELETE session'] = () => Promise.reject(new TypeError('failed'));
    await page.click('Sign out');
    expect(page.text()).toContain('You are still signed in');
    expect(page.router.currentRoute.value.path).toBe('/overview');
  });

  it('returns to the sign-in page when the session ends, and comes back', async () => {
    const page = await openApp('/overview');
    server.routes['GET status'] = () => json(problem('UNAUTHORIZED', 'Sign in'), 401);
    await page.click('Refresh');
    expect(page.router.currentRoute.value.path).toBe('/sign-in');

    server.routes['GET status'] = status();
    server.routes['POST session'] = SIGNED_IN;
    await page.fill('Password', 'the password');
    await page.submit();
    expect(page.router.currentRoute.value.path).toBe('/overview');
  });
});

describe('shell', () => {
  it('leads to every page, and marks the current one', async () => {
    const page = await openApp();
    for (const name of ['Overview', 'Providers', 'Plugins', 'Diagnostics', 'Discover']) {
      await page.click(name);
      // The page of the plugins is loaded when it is opened, which may take longer.
      await vi.waitFor(() => {
        expect(document.title).toBe(`${name} · trickstarr.`);
      });
      expect(page.one('nav [aria-current="page"]').textContent.trim()).toBe(name);
    }
  });

  it('moves the focus to a new page, and to the content on demand', async () => {
    const page = await openApp();
    page.link('Overview').focus();
    await page.click('Overview');
    expect(document.activeElement).toBe(page.one('main'));
    page.button('Refresh').focus();
    await page.click('Skip to content');
    expect(document.activeElement).toBe(page.one('main'));
  });

  it('answers unknown addresses itself', async () => {
    const page = await openApp('/no/such/page');
    expect(page.text()).toContain('There is no page at this address.');
  });

  it('changes the theme and remembers it', async () => {
    const page = await openApp('/overview');
    const root = document.documentElement;
    await page.click('Theme: system. Change to light');
    expect(root.dataset['theme']).toBe('light');
    await page.click('Theme: light. Change to dark');
    expect(root.dataset['theme']).toBe('dark');
    expect(localStorage.getItem('trickstarr.theme')).toBe('dark');
    await page.click('Theme: dark. Change to system');
    expect(root.dataset['theme']).toBeUndefined();
    expect(localStorage.length).toBe(0);
  });

  it('works where nothing can be stored', async () => {
    const page = await openApp('/overview');
    const blocked = {
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => undefined,
    };
    vi.stubGlobal('localStorage', { ...blocked, clear: () => undefined });
    await page.click('Theme: system. Change to light');
    expect(document.documentElement.dataset['theme']).toBe('light');
    await page.click('Theme: light. Change to dark');
    await page.click('Theme: dark. Change to system');
  });

  it('links the documentation beside the UI', async () => {
    const page = await openApp();
    const link = page.link('API documentation, in a new tab');
    expect(link.href).toBe('http://localhost:8080/docs/');
    expect(link.rel).toBe('noreferrer');
  });
});

describe('shortcuts', () => {
  it('open pages with two keys', async () => {
    const page = await openApp('/overview');
    for (const [key, path] of [
      ['p', '/providers'],
      ['l', '/plugins'],
      ['o', '/overview'],
      ['d', '/'],
    ] as const) {
      (document.activeElement as HTMLElement | null)?.blur();
      await page.press('g');
      await page.press(key);
      expect(page.router.currentRoute.value.path).toBe(path);
    }
  });

  it('put the cursor into the search, but do not get in the way of typing', async () => {
    const page = await openApp();
    (document.activeElement as HTMLElement).blur();
    await page.press('/', { ctrlKey: true });
    expect(document.activeElement).toBe(document.body);
    await page.press('/');
    expect((document.activeElement as HTMLInputElement).type).toBe('search');
    await page.press('?');
    expect(page.all('[role="dialog"]')).toHaveLength(0);
  });

  it('are listed, and can be turned off', async () => {
    const page = await openApp('/overview');
    await page.press('?');
    expect(page.one('[role="dialog"]').textContent).toContain('Next result');
    const box = page.one<HTMLInputElement>('[role="dialog"] input[type="checkbox"]');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    await page.click('Close');
    expect(localStorage.getItem('trickstarr.shortcuts')).toBe('off');
    await page.press('g');
    await page.press('p');
    expect(page.router.currentRoute.value.path).toBe('/overview');

    await page.click('Shortcuts');
    const again = page.one<HTMLInputElement>('[role="dialog"] input[type="checkbox"]');
    expect(again.checked).toBe(false);
    again.checked = true;
    again.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('trickstarr.shortcuts')).toBeNull();
  });
});
