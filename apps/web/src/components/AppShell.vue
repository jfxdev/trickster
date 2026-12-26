<script setup lang="ts">
import {
  BookOpen,
  Gauge,
  Keyboard,
  LogOut,
  Monitor,
  Moon,
  Plug,
  Radar,
  Search,
  SlidersHorizontal,
  Sun,
} from '@lucide/vue';
import { computed, ref, shallowRef, useTemplateRef } from 'vue';
import { useRouter } from 'vue-router';
import type { ApiError } from '../api/client.js';
import { asApiError } from '../app/load.js';
import { DOCS_URL } from '../app/links.js';
import { signOut } from '../app/session.js';
import { useShortcuts } from '../app/shortcuts.js';
import { nextTheme, setTheme, theme } from '../app/theme.js';
import BrandMark from './BrandMark.vue';
import ErrorNotice from './ErrorNotice.vue';
import ShortcutHelp from './ShortcutHelp.vue';

const PAGES = [
  { to: '/', text: 'Discover', icon: Search },
  { to: '/overview', text: 'Overview', icon: Gauge },
  { to: '/providers', text: 'Providers', icon: Radar },
  { to: '/plugins', text: 'Plugins', icon: Plug },
  { to: '/diagnostics', text: 'Diagnostics', icon: SlidersHorizontal },
];
const THEME_ICONS = { system: Monitor, light: Sun, dark: Moon };

const router = useRouter();
const main = useTemplateRef('main');
const isHelpOpen = ref(false);
const error = shallowRef<ApiError>();
const upcoming = computed(() => nextTheme(theme.value));
const themeText = computed(() => `Theme: ${theme.value}. Change to ${upcoming.value}`);

const go = (path: string) => () => {
  void router.push(path);
};
useShortcuts({
  '?': () => {
    isHelpOpen.value = true;
  },
  'g d': go('/'),
  'g o': go('/overview'),
  'g p': go('/providers'),
  'g l': go('/plugins'),
});

async function leave(): Promise<void> {
  error.value = undefined;
  try {
    await signOut();
  } catch (reason) {
    error.value = asApiError(reason);
  }
}
</script>

<template>
  <!-- A link to `#main` would lead to the base address of the page, which is another one. -->
  <button type="button" class="skip button" @click="main?.focus()">Skip to content</button>
  <header class="bar">
    <div class="inner">
      <RouterLink to="/" class="home" aria-label="trickstarr. Discover"><BrandMark /></RouterLink>
      <nav aria-label="Pages">
        <RouterLink v-for="{ to, text, icon } in PAGES" :key="to" :to="to">
          <component :is="icon" :size="18" class="glyph" aria-hidden="true" />
          {{ text }}
        </RouterLink>
      </nav>
      <div class="tools">
        <button
          type="button"
          class="button quiet icon keys"
          aria-label="Shortcuts"
          title="Shortcuts"
          @click="isHelpOpen = true"
        >
          <Keyboard :size="16" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="button quiet icon"
          :aria-label="themeText"
          :title="themeText"
          @click="setTheme(upcoming)"
        >
          <component :is="THEME_ICONS[theme]" :size="16" aria-hidden="true" />
        </button>
        <a
          class="button quiet icon"
          :href="DOCS_URL"
          target="_blank"
          rel="noreferrer"
          aria-label="API documentation, in a new tab"
          title="API documentation"
        >
          <BookOpen :size="16" aria-hidden="true" />
        </a>
        <button
          type="button"
          class="button quiet icon"
          aria-label="Sign out"
          title="Sign out"
          @click="leave"
        >
          <LogOut :size="16" aria-hidden="true" />
        </button>
      </div>
    </div>
  </header>
  <main ref="main" tabindex="-1">
    <ErrorNotice v-if="error" :error="error" title="You are still signed in" />
    <slot />
  </main>
  <ShortcutHelp v-model:visible="isHelpOpen" />
</template>

<style scoped>
.skip {
  position: fixed;
  top: var(--space-1);
  left: var(--space-1);
  z-index: 2;
}

.skip:not(:focus) {
  transform: translateY(-200%);
}

.bar {
  position: sticky;
  top: 0;
  z-index: 1;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}

.inner {
  display: flex;
  align-items: center;
  gap: var(--space-6);
  max-width: var(--content);
  height: var(--bar);
  margin: 0 auto;
  padding: 0 var(--space-4);
}

.home {
  display: inline-flex;
  align-items: center;
  height: 100%;
  text-decoration: none;
}

nav {
  display: flex;
  height: 100%;
}

nav a {
  display: inline-flex;
  align-items: center;
  padding: 0 var(--space-2);
  border-block: 2px solid transparent;
  color: var(--text-muted);
  font-size: var(--text-sm);
  text-decoration: none;
}

nav a:hover {
  color: var(--text);
}

nav a[aria-current='page'] {
  border-bottom-color: var(--strong);
  color: var(--text);
  font-weight: 600;
}

nav a:focus-visible {
  outline-offset: -2px;
}

.glyph {
  display: none;
}

.tools {
  display: flex;
  margin-left: auto;
}

main {
  max-width: var(--content);
  margin: 0 auto;
  padding: var(--space-4);
}

/* On a phone the pages move to the bottom, within reach of a thumb. */
@media (width < 44rem) {
  nav {
    position: fixed;
    inset: auto 0 0;
    justify-content: space-around;
    height: calc(3.25rem + env(safe-area-inset-bottom));
    padding-bottom: env(safe-area-inset-bottom);
    border-top: 1px solid var(--border);
    background: var(--bg);
  }

  nav a {
    flex: 1;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    min-width: 0;
    padding: 0;
    border-bottom: 0;
    font-size: 0.6875rem;
  }

  nav a[aria-current='page'] {
    border-top-color: var(--strong);
  }

  .glyph {
    display: block;
  }

  .keys {
    display: none;
  }

  main {
    padding-bottom: calc(5rem + env(safe-area-inset-bottom));
  }
}
</style>
