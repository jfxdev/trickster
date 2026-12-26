import { nextTick } from 'vue';
import { createRouter, createWebHistory, type RouterHistory } from 'vue-router';
import { rememberDestination } from './app/destination.js';
import { loadSession, sessionStatus } from './app/session.js';
import DiagnosticsView from './views/DiagnosticsView.vue';
import DiscoverView from './views/DiscoverView.vue';
import NotFoundView from './views/NotFoundView.vue';
import OverviewView from './views/OverviewView.vue';
import ProvidersView from './views/ProvidersView.vue';
import SignInView from './views/SignInView.vue';

declare module 'vue-router' {
  interface RouteMeta {
    readonly title: string;
    /** Shown without a session. */
    readonly isPublic?: boolean;
  }
}

export const SIGN_IN = '/sign-in';

export function createAppRouter(
  history: RouterHistory = createWebHistory(new URL(document.baseURI).pathname),
) {
  const router = createRouter({
    history,
    routes: [
      { path: '/', component: DiscoverView, meta: { title: 'Discover' } },
      { path: '/overview', component: OverviewView, meta: { title: 'Overview' } },
      { path: '/providers', component: ProvidersView, meta: { title: 'Providers' } },
      {
        path: '/plugins',
        component: () => import('./views/PluginsView.vue'),
        meta: { title: 'Plugins' },
      },
      { path: '/diagnostics', component: DiagnosticsView, meta: { title: 'Diagnostics' } },
      { path: SIGN_IN, component: SignInView, meta: { title: 'Sign in', isPublic: true } },
      { path: '/:rest(.*)*', component: NotFoundView, meta: { title: 'Not found' } },
    ],
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- The replacement is experimental.
    scrollBehavior: (_to, _from, saved) => saved ?? { top: 0 },
  });

  router.beforeEach(async (to) => {
    if (sessionStatus.value === 'unknown') await loadSession();
    const isSignedIn = sessionStatus.value === 'signed-in';
    if (to.meta.isPublic === true) return isSignedIn ? '/' : true;
    if (isSignedIn) return true;
    rememberDestination(to.fullPath);
    return SIGN_IN;
  });
  // An update has replaced the files that this page was going to load. A new page knows the new ones.
  router.onError((_error, to, from) => {
    if (from.matched.length > 0) location.assign(router.resolve(to.fullPath).href);
  });
  router.afterEach(async (to, from, failure) => {
    if (failure !== undefined) return;
    document.title = `${to.meta.title} · trickstarr.`;
    // The first page has the focus where the browser puts it. Later ones start from their top.
    if (from.matched.length === 0) return;
    await nextTick();
    if (document.activeElement === document.body || document.activeElement?.closest('nav')) {
      document.querySelector('main')?.focus({ preventScroll: true });
    }
  });
  return router;
}
