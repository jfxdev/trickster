import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Every metric must reach this globally and in each listed package.
const gate = { statements: 80, branches: 80, functions: 80, lines: 80 };
const providers = readdirSync(source('providers'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `providers/${entry.name}/src/**`);
const packages = [
  'apps/server/src/**',
  'apps/web/src/**',
  'packages/sdk/src/**',
  'packages/provider-testing/src/**',
  // Decides what is published, so it is held to the same.
  'scripts/release/**',
];

export default defineConfig({
  test: {
    projects: [
      {
        resolve: {
          // Tests run against sources, so coverage is attributed to them.
          alias: {
            '@trickstarr/sdk': source('packages/sdk/src/index.ts'),
            '@trickstarr/provider-testing': source('packages/provider-testing/src/index.ts'),
            '@trickstarr/provider-mock': source('providers/mock/src/index.ts'),
            '@trickstarr/server': source('apps/server/src/index.ts'),
          },
        },
        test: {
          name: 'node',
          // The browser tests of the web UI start the server, so they run here, too.
          include: ['{apps,packages,providers}/*/tests/**/*.test.ts', 'tests/**/*.test.ts'],
          exclude: ['apps/web/tests/components/**'],
          testTimeout: 15_000,
        },
      },
      './apps/web/vitest.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['{apps,packages,providers}/*/src/**/*.{ts,vue}', 'scripts/release/**/*.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        ...gate,
        ...Object.fromEntries([...packages, ...providers].map((glob) => [glob, gate])),
      },
    },
  },
});
