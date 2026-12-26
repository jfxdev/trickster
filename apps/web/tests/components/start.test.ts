import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SIGNED_OUT } from '../support/data.js';
import { settle } from '../support/mount.js';
import { fakeServer } from '../support/server.js';

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
});
afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('starts with the page that fits the session', async () => {
  localStorage.setItem('trickstarr.theme', 'dark');
  localStorage.setItem('trickstarr.shortcuts', 'off');
  fakeServer({ 'GET session': SIGNED_OUT });
  await import('../../src/main.js');
  await settle();
  expect(document.querySelector('#app')?.textContent).toContain('Sign in');
  const { theme } = await import('../../src/app/theme.js');
  const { shortcutsEnabled } = await import('../../src/app/shortcuts.js');
  expect(theme.value).toBe('dark');
  expect(shortcutsEnabled.value).toBe(false);
  // PrimeVue would add its own, which the content security policy forbids.
  expect(document.querySelectorAll('style[data-primevue-style-id]')).toHaveLength(0);
});

it('says so if the server cannot be reached', async () => {
  fakeServer({ 'GET session': () => Promise.reject(new TypeError('failed')) });
  const reload = vi.spyOn(location, 'reload').mockReturnValue();
  await import('../../src/main.js');
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'No connection to the server',
  );
  document.querySelector('button')?.click();
  expect(reload).toHaveBeenCalledOnce();
});
