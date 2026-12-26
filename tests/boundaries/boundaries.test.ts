import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

// No boundary rule reads types, so linting here does not load the TypeScript program. `pnpm lint`
// runs the same rules with it.
const eslint = new ESLint({
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  overrideConfig: tseslint.configs.disableTypeChecked,
});
const BOUNDARY_RULES = new Set([
  'local/boundaries',
  'no-restricted-globals',
  'no-eval',
  'no-new-func',
  'no-restricted-syntax',
  'vue/no-v-html',
]);

/** Lints `code` as if it replaced an existing file, and returns the boundary rules it breaks. */
async function broken(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  expect(result?.fatalErrorCount).toBe(0);
  return (result?.messages ?? []).flatMap((message) =>
    message.ruleId !== null && BOUNDARY_RULES.has(message.ruleId) ? [message.ruleId] : [],
  );
}

const PROVIDER = 'providers/mock/src/provider.ts';

describe('provider boundary', () => {
  it.each([
    ['a Node built-in', "import 'node:fs';"],
    ['the server', "import '@trickstarr/server';"],
    ['server sources by path', "import '../../../apps/server/src/composition-root.js';"],
    ['another provider', "import '../../other/src/index.js';"],
    ['an SDK deep path', "import '@trickstarr/sdk/dist/errors.js';"],
    ['the testing toolkit at runtime', "import '@trickstarr/provider-testing';"],
    ['a network client', "import 'undici';"],
    ['a re-export', "export * from 'fastify';"],
    ['a named re-export', "export { x } from 'redis';"],
    ['a type import', "export type T = import('@trickstarr/server').Application;"],
    ['require syntax', "import fs = require('node:fs');\nexport { fs };"],
    ['dynamic import', "export const load = () => import('@trickstarr/sdk');"],
  ])('forbids %s', async (_name, code) => {
    await expect(broken(PROVIDER, code)).resolves.toContain('local/boundaries');
  });

  it.each([
    ['process', 'export const x = process.env;', 'no-restricted-globals'],
    ['fetch', "export const x = () => fetch('https://a.example');", 'no-restricted-globals'],
    ['timers', 'setInterval(() => undefined, 1);', 'no-restricted-globals'],
    ['the global object', 'export const x = globalThis;', 'no-restricted-globals'],
    ['eval', "eval('1');", 'no-eval'],
    ['Function', "export const x = new Function('return 1');", 'no-new-func'],
  ])('forbids %s', async (_name, code, rule) => {
    await expect(broken(PROVIDER, code)).resolves.toContain(rule);
  });

  it('allows the SDK, a parsing library and local files', async () => {
    const code = "import '@trickstarr/sdk';\nimport 'zod';\nimport './manifest.js';";
    await expect(broken(PROVIDER, code)).resolves.toEqual([]);
  });

  it('restricts provider tests too', async () => {
    await expect(
      broken('providers/mock/tests/provider.test.ts', "import '@trickstarr/server';"),
    ).resolves.toEqual(['local/boundaries']);
  });
});

describe('layer boundaries', () => {
  it.each([
    ['SDK', 'packages/sdk/src/text.ts', "import 'fastify';"],
    ['SDK', 'packages/sdk/src/text.ts', "import 'node:fs';"],
    ['toolkit', 'packages/provider-testing/src/fakes.ts', "import '@trickstarr/server';"],
    ['domain', 'apps/server/src/domain/errors.ts', "import '../infrastructure/config.js';"],
    ['application', 'apps/server/src/application/ports.ts', "import 'fastify';"],
    [
      'application',
      'apps/server/src/application/ports.ts',
      "import '../infrastructure/logger.js';",
    ],
    ['API', 'apps/server/src/api/errors.ts', "import '../infrastructure/logger.js';"],
    ['core', 'apps/server/src/application/ports.ts', "import '@trickstarr/provider-mock';"],
    ['wiring', 'apps/server/src/run.ts', "import '@trickstarr/provider-mock';"],
  ])('constrains the %s layer in %s', async (_layer, file, code) => {
    await expect(broken(file, code)).resolves.toContain('local/boundaries');
  });

  it.each(['playwright-core', '@ghostery/adblocker'])(
    'lets only the shared scraper import %s',
    async (library) => {
      const code = `import '${library}';`;
      await expect(
        broken('apps/server/src/infrastructure/scraper/dialer.ts', code),
      ).resolves.toEqual([]);
      for (const file of [
        'apps/server/src/infrastructure/logger.ts',
        'apps/server/src/application/ports.ts',
        'apps/server/src/composition-root.ts',
        PROVIDER,
      ]) {
        await expect(broken(file, code)).resolves.toEqual(['local/boundaries']);
      }
    },
  );

  it.each([
    ['docs.ts', '@fastify/swagger'],
    ['docs.ts', '@fastify/swagger-ui'],
    ['serializers.ts', '@fastify/fast-json-stringify-compiler'],
  ])('lets only %s of the API import %s', async (owner, library) => {
    const code = `import '${library}';`;
    await expect(broken(`apps/server/src/api/${owner}`, code)).resolves.toEqual([]);
    for (const file of [
      'apps/server/src/api/app.ts',
      'apps/server/src/api-composition.ts',
      'apps/server/src/application/ports.ts',
      PROVIDER,
    ]) {
      await expect(broken(file, code)).resolves.toEqual(['local/boundaries']);
    }
  });

  it('lets the web UI see nothing of the server but its types', async () => {
    const file = 'apps/web/src/api/endpoints.ts';
    const contract = "from '@trickstarr/server/contract';";
    await expect(broken(file, `import type { ReleaseDto } ${contract}`)).resolves.toEqual([]);
    await expect(broken(file, `export type { ReleaseDto } ${contract}`)).resolves.toEqual([]);
    for (const code of [
      `import { ReleaseDto } ${contract}`,
      "import type { Application } from '@trickstarr/server';",
      "import type { SearchQuery } from '@trickstarr/sdk';",
      "import '../../../server/src/contract.js';",
      "import 'node:fs';",
      "import 'zod';",
    ]) {
      await expect(broken(file, code), code).resolves.toEqual(['local/boundaries']);
    }
  });

  it('applies to the components of the web UI, too', async () => {
    const component = (code: string) =>
      broken(
        'apps/web/src/components/StatusTag.vue',
        `<script setup lang="ts">\n${code}\n</script>\n<template><p>x</p></template>`,
      );
    await expect(component("import 'axios';")).resolves.toEqual(['local/boundaries']);
    await expect(component('void process.env;')).resolves.toEqual(['no-restricted-globals']);
    await expect(component("import { ref } from 'vue';\nref(1);")).resolves.toEqual([]);
  });

  it.each([
    ['a request beside the client', "void fetch('/x');"],
    ['storage beside the preferences', "localStorage.setItem('password', 'x');"],
    ['more storage', "sessionStorage.setItem('password', 'x');"],
    ['markup from a string', "document.body.innerHTML = '<p>';"],
  ])('forbids the web UI %s', async (_name, code) => {
    const rules = await broken('apps/web/src/app/links.ts', code);
    expect(rules).toHaveLength(1);
  });

  it('forbids markup in templates', async () => {
    const code = '<script setup lang="ts">\n</script>\n<template><p v-html="\'x\'" /></template>';
    await expect(broken('apps/web/src/components/StatusTag.vue', code)).resolves.toEqual([
      'vue/no-v-html',
    ]);
  });

  it('lets only the shared cache import a Redis client', async () => {
    const code = "import '@redis/client';";
    const cache = 'apps/server/src/infrastructure/cache/redis-store.ts';
    await expect(broken(cache, code)).resolves.toEqual([]);
    for (const file of [
      'apps/server/src/infrastructure/logger.ts',
      'apps/server/src/application/cache/response-cache.ts',
      'apps/server/src/search-composition.ts',
      PROVIDER,
    ]) {
      await expect(broken(file, code)).resolves.toEqual(['local/boundaries']);
    }
  });

  it.each([
    'node:child_process',
    'node:fs',
    'node:fs/promises',
    'node:module',
    'node:net',
    'node:vm',
    'node:worker_threads',
    '../plugins/import-artifact.js',
  ])('keeps %s away from the plugin sources', async (module) => {
    const file = 'apps/server/src/infrastructure/plugin-sources/npm-source.ts';
    await expect(broken(file, `import '${module}';`)).resolves.toEqual(['local/boundaries']);
  });

  it('lets only the plugin importer load modules dynamically', async () => {
    const code = 'export const load = (url: string) => import(url);';
    const plugins = 'apps/server/src/infrastructure/plugins';
    await expect(broken(`${plugins}/import-artifact.ts`, code)).resolves.toEqual([]);
    for (const file of [
      `${plugins}/verify-plugin.ts`,
      `${plugins}/directory-provider-loader.ts`,
      'apps/server/src/infrastructure/logger.ts',
      'apps/server/src/application/provider-registry.ts',
      'apps/server/src/composition-root.ts',
    ]) {
      await expect(broken(file, code)).resolves.toEqual(['local/boundaries']);
    }
  });

  it('lets only the router of the web UI load its own pages later', async () => {
    const page = "export const load = () => import('./views/PluginsView.vue');";
    await expect(broken('apps/web/src/router.ts', page)).resolves.toEqual([]);
    await expect(broken('apps/web/src/main.ts', page)).resolves.toEqual(['local/boundaries']);
    for (const code of [
      'export const load = (url: string) => import(url);',
      "export const load = () => import('https://elsewhere.example/page.js');",
      "export const load = () => import('@trickstarr/server');",
    ]) {
      await expect(broken('apps/web/src/router.ts', code)).resolves.toEqual(['local/boundaries']);
    }
  });

  it('lets only the composition root register a provider package', async () => {
    const root = 'apps/server/src/composition-root.ts';
    await expect(broken(root, "import '@trickstarr/provider-mock';")).resolves.toEqual([]);
    await expect(broken(root, "import '@trickstarr/provider-testing';")).resolves.toEqual([
      'local/boundaries',
    ]);
  });
});

describe('the way to provider code', () => {
  const src = 'apps/server/src';
  const services = [
    `${src}/application/search/search-service.ts`,
    `${src}/application/provider-health.ts`,
    `${src}/api/app.ts`,
    `${src}/infrastructure/logger.ts`,
    `${src}/search-composition.ts`,
  ];
  // `@` stands for the path from the linted file to `apps/server/src`.
  const from = (file: string, code: string) => {
    const depth = file.slice(src.length + 1).split('/').length - 1;
    return code.replaceAll('@/', depth === 0 ? './' : '../'.repeat(depth));
  };

  it.each([
    ['provider objects', "import type { Provider } from '@trickstarr/sdk';"],
    [
      'provider objects under another name',
      "import type { Provider as P } from '@trickstarr/sdk';",
    ],
    ['the SDK as a whole', "import type * as sdk from '@trickstarr/sdk';"],
    ['provider objects by import type', "export type P = import('@trickstarr/sdk').Provider;"],
    ['a re-export of provider objects', "export type { Provider } from '@trickstarr/sdk';"],
    ['a re-export of the whole SDK', "export * from '@trickstarr/sdk';"],
    ['contexts', "import type { ProviderContext } from '@trickstarr/sdk';"],
    ['context factories', "import '@/application/provider-context.js';"],
    ['loaded code', "import '@/application/execution/executable-providers.js';"],
    ['registration', "import { registerProviders } from '@/application/provider-registry.js';"],
    ['loaders', "import type { ProviderLoader } from '@/application/ports.js';"],
    ['candidates', "export type C = import('@/application/ports.js').ProviderCandidate;"],
    [
      'the executor',
      "import type { ProviderExecutor } from '@/application/execution/provider-executor.js';",
    ],
    ['executor construction', "import '@/application/execution/create-executor.js';"],
    ['a second admission policy', "import * as calls from '@/application/provider-calls.js';"],
    ['a second scheduler', "import { createScheduler } from '@/application/network/scheduler.js';"],
    ['the public entry point', "import '@/index.js';"],
  ])('is closed to services: %s', async (_name, code) => {
    for (const file of services) {
      await expect(broken(file, from(file, code)), file).resolves.toContain('local/boundaries');
    }
  });

  it.each([
    ['infrastructure/execution/in-process-executor.js'],
    ['infrastructure/plugins/directory-provider-loader.js'],
    ['infrastructure/static-provider-loader.js'],
  ])('is closed to the search wiring: %s', async (module) => {
    const code = `import './${module}';`;
    await expect(broken(`${src}/search-composition.ts`, code)).resolves.toEqual([
      'local/boundaries',
    ]);
  });

  it('is open to what a service needs', async () => {
    const code = [
      "import type { ProviderManifest, SearchQuery } from '@trickstarr/sdk';",
      "import type { ProviderCalls } from '@/application/provider-calls.js';",
      "import type { ProviderRegistry } from '@/application/provider-registry.js';",
      "import type { ProviderIdentity } from '@/application/execution/provider-executor.js';",
    ].join('\n');
    for (const file of services) await expect(broken(file, from(file, code))).resolves.toEqual([]);
  });

  it('is open to the executor and to registration', async () => {
    const executor = `${src}/infrastructure/execution/in-process-executor.ts`;
    const registration = `${src}/application/provider-registry.ts`;
    const context = "import '@/application/provider-context.js';";
    await expect(broken(executor, from(executor, context))).resolves.toEqual([]);
    const loaded = "import '@/application/execution/executable-providers.js';";
    await expect(broken(registration, from(registration, loaded))).resolves.toEqual([]);
  });
});
