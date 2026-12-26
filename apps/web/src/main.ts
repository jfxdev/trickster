import PrimeVue from 'primevue/config';
import { createApp } from 'vue';
import './styles/tokens.css';
import './styles/base.css';
import './styles/controls.css';
import App from './App.vue';
import StartFailed from './StartFailed.vue';
import { asApiError } from './app/load.js';
import { createAppRouter } from './router.js';

const router = createAppRouter();
const app = createApp(App).use(PrimeVue, { unstyled: true }).use(router);

// Not a top-level `await`: the plugins page waits for this file, and `isReady` for that page. See vite.config.ts.
async function start(): Promise<void> {
  try {
    // Finds out whether there is a session, so the right page is the first that is seen.
    await router.isReady();
    app.mount('#app');
  } catch (error) {
    createApp(StartFailed, { error: asApiError(error) }).mount('#app');
  }
}

void start();
