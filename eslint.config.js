import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import pluginVue from 'eslint-plugin-vue';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import vueParser from 'vue-eslint-parser';
import boundaries from './tools/eslint-boundaries.js';

// Capabilities that must arrive through a port instead of being taken from the runtime.
const ambient = (names, message) => names.map((name) => ({ name, message }));
const HOST_GLOBALS = ['process', 'fetch', 'WebSocket', 'EventSource', 'globalThis', 'global'];
const SCHEDULING_GLOBALS = ['setTimeout', 'setInterval', 'setImmediate'];
const MODULE_GLOBALS = ['require', 'module', '__dirname', '__filename'];

const typeAware = {
  projectService: true,
  tsconfigRootDir: import.meta.dirname,
  extraFileExtensions: ['.vue'],
};

export default defineConfig(
  { ignores: ['**/dist/**', 'coverage/**', 'tests/external-consumer/**'] },
  js.configs.recommended,
  {
    files: ['**/*.{ts,vue}'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: typeAware },
  },
  {
    files: ['**/*.vue'],
    extends: [pluginVue.configs['flat/recommended']],
    languageOptions: {
      parser: vueParser,
      parserOptions: { ...typeAware, parser: tseslint.parser },
    },
    rules: {
      // Metadata comes from strangers. It is text and never markup.
      'vue/no-v-html': 'error',
      'vue/no-v-text-v-html-on-component': 'error',
      // The compiler knows them from the types, which this rule cannot read everywhere.
      'vue/require-default-prop': 'off',
      // TypeScript knows better, also in templates.
      'no-undef': 'off',
    },
  },
  { files: ['**/*.{js,mjs}'], languageOptions: { globals: globals.node } },
  {
    files: ['{apps,packages,providers}/*/src/**/*.{ts,vue}', 'providers/*/tests/**/*.ts'],
    plugins: { local: { rules: { boundaries } } },
    rules: { 'local/boundaries': 'error' },
  },
  {
    files: ['providers/*/src/**/*.ts', 'packages/sdk/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...ambient(
          [...HOST_GLOBALS, ...SCHEDULING_GLOBALS, ...MODULE_GLOBALS],
          'Use the capabilities of ProviderContext.',
        ),
      ],
      'no-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['apps/server/src/{domain,application,api}/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...ambient(HOST_GLOBALS, 'Use an application port implemented by infrastructure.'),
      ],
    },
  },
  {
    files: ['apps/web/{src,tests}/**/*.{ts,vue}'],
    rules: {
      // These need the types of components, which only vue-tsc can read. It checks them strictly.
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,vue}'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...ambient(['process', 'Buffer', 'global', ...MODULE_GLOBALS], 'This runs in a browser.'),
        ...ambient(['sessionStorage', 'indexedDB'], 'Nothing but preferences may be stored.'),
      ],
      'no-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    // One file talks to the server, and one stores preferences.
    files: ['apps/web/src/**/*.{ts,vue}'],
    ignores: ['apps/web/src/api/client.ts', 'apps/web/src/app/preferences.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'].map((name) => ({
          selector: `:matches(CallExpression, NewExpression)[callee.name='${name}']`,
          message: 'Use the client in api/client.ts.',
        })),
        {
          selector: "MemberExpression[object.name='localStorage']",
          message: 'Use app/preferences.ts, which stores nothing about the use of Trickstarr.',
        },
        {
          selector: 'MemberExpression[property.name=/^(innerHTML|outerHTML|insertAdjacentHTML)$/]',
          message: 'Metadata comes from strangers. Show it as text.',
        },
      ],
    },
  },
  {
    files: ['apps/web/public/*.js'],
    languageOptions: { globals: globals.browser, sourceType: 'script' },
  },
  prettier,
);
