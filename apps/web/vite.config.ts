import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * PrimeVue is used unstyled, but would still carry the styles of its components and add a `<style>` element,
 * which the content security policy forbids. Its buttons carry a click effect that is never turned on. All are
 * replaced by nothing.
 */
export const withoutPrimeExtras = [
  { find: /^@primevue\/core\/usestyle$/, replacement: source('src/vendor/no-runtime-styles.ts') },
  { find: /^@primeuix\/styles(\/.*)?$/, replacement: source('src/vendor/no-component-styles.ts') },
  { find: /^primevue\/ripple$/, replacement: source('src/vendor/no-ripple.ts') },
];

export default defineConfig(({ command }) => ({
  // Relative, so that the same build works behind a proxy that adds a path.
  base: command === 'build' ? './' : '/ui/',
  plugins: [vue()],
  resolve: { alias: withoutPrimeExtras },
  define: { __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false' },
  build: {
    // The first versions with `light-dark()`, so that every color is stated once. See ADR 020.
    target: ['chrome123', 'firefox120', 'safari17.5'],
    // Inlined files would need `data:` in the content security policy.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // One file for what the first page needs, since smaller ones compress worse. It includes the entry, so nothing there
    // may use a top-level `await`: a page loaded later waits for this file.
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'index', tags: ['$initial'] }] } },
    },
    // Notices of everything in the bundle. They go into the image and are not served.
    license: true,
  },
  server: { proxy: { '/ui/api': 'http://127.0.0.1:8080' } },
}));
