import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from './tools/eslint-boundaries.js';

// Capabilities that must arrive through a port instead of being taken from the runtime.
const ambient = (names, message) => names.map((name) => ({ name, message }));
const HOST_GLOBALS = ['process', 'fetch', 'WebSocket', 'EventSource', 'globalThis', 'global'];
const SCHEDULING_GLOBALS = ['setTimeout', 'setInterval', 'setImmediate'];
const MODULE_GLOBALS = ['require', 'module', '__dirname', '__filename'];

export default defineConfig(
  { ignores: ['**/dist/**', 'coverage/**', 'tests/external-consumer/**'] },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  { files: ['**/*.{js,mjs}'], languageOptions: { globals: globals.node } },
  {
    files: ['{apps,packages,providers}/*/src/**/*.ts', 'providers/*/tests/**/*.ts'],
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
  prettier,
);
