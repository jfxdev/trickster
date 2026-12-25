import PrimeVue from 'primevue/config';
import { createApp, nextTick } from 'vue';
import { createMemoryHistory } from 'vue-router';
import App from '../../src/App.vue';
import { adoptSession } from '../../src/api/client.js';
import { loadSession } from '../../src/app/session.js';
import { createAppRouter } from '../../src/router.js';
import { SIGNED_OUT } from './data.js';

/** Lets answers arrive and the page show them. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await new Promise((resolve) => setTimeout(resolve));
    await nextTick();
  }
}

const open: (() => void)[] = [];

/** The whole application at one of its pages. */
export async function openApp(path = '/') {
  const host = document.createElement('div');
  host.id = 'app';
  document.body.append(host);
  const router = createAppRouter(createMemoryHistory());
  const app = createApp(App).use(PrimeVue, { unstyled: true }).use(router);
  await router.push(path);
  app.mount(host);
  open.push(() => {
    app.unmount();
    host.remove();
  });
  await settle();
  return { ...query(), router };
}

export async function closeAll(): Promise<void> {
  for (const close of open.splice(0)) close();
  document.body.replaceChildren();
  localStorage.clear();
  await settle();
  adoptSession(SIGNED_OUT);
}

/** The module keeps the state of the session. This asks the fake server for it again. */
export const refreshSession = loadSession;

const clean = (text: string | null | undefined): string =>
  (text ?? '').replaceAll(/\s+/g, ' ').trim();

function query() {
  // Panels are at the end of the body, so this is the whole page.
  const all = (selector: string): HTMLElement[] => [
    ...document.body.querySelectorAll<HTMLElement>(selector),
  ];
  // The test knows which element it asks for, as with `querySelector`.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  const one = <E extends HTMLElement>(selector: string): E => {
    const element = document.body.querySelector<E>(selector);
    if (element === null) throw new Error(`Nothing matches ${selector}`);
    return element;
  };
  const named = (selector: string, name: string): HTMLElement => {
    const found = all(selector).find(
      (element) => (element.getAttribute('aria-label') ?? clean(element.textContent)) === name,
    );
    if (found === undefined) throw new Error(`Nothing is called ${name}`);
    return found;
  };
  return {
    all,
    one,
    text: () => clean(document.body.textContent),
    button: (name: string) => named('button', name) as HTMLButtonElement,
    link: (name: string) => named('a', name) as HTMLAnchorElement,
    click: async (name: string) => {
      named('button, a, label', name).click();
      await settle();
    },
    fill: async (label: string, value: string) => {
      const id = named('label', label).getAttribute('for') ?? '';
      const field = one<HTMLInputElement>(`[id="${id}"]`);
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
    },
    submit: async () => {
      one('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
    },
    press: async (key: string, more: KeyboardEventInit = {}) => {
      const target = document.activeElement ?? document.body;
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }),
      );
      await settle();
    },
  };
}
export type Page = Awaited<ReturnType<typeof openApp>>;
