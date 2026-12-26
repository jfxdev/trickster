import { dirname, relative, resolve, sep } from 'node:path';

/**
 * Import policy per layer. `bare` lists the module specifiers a layer may import (anything else,
 * including Node built-ins and SDK deep paths, is rejected). `within` lists the directories that
 * relative imports must stay inside. `types` lists modules of which only types may be imported.
 * `dynamic` permits `import()`, and `lazy` permits it for a path that is written out and allowed.
 */
function policyFor(file) {
  const [top, name, folder, ...rest] = file.split('/');

  if (top === 'providers' && folder === 'src') {
    return {
      layer: `provider "${name}"`,
      bare: [/^@trickstarr\/sdk$/, /^zod$/],
      within: [`providers/${name}/src`],
    };
  }
  if (top === 'providers' && folder === 'tests') {
    return {
      layer: `tests of provider "${name}"`,
      bare: [/^@trickstarr\/sdk$/, /^@trickstarr\/provider-testing$/, /^vitest$/, /^zod$/],
      within: [`providers/${name}`],
    };
  }
  if (top === 'packages' && name === 'sdk' && folder === 'src') {
    return { layer: 'SDK', bare: [/^zod$/, /^semver\//], within: ['packages/sdk/src'] };
  }
  if (top === 'packages' && name === 'provider-testing' && folder === 'src') {
    return {
      layer: 'testing toolkit',
      bare: [/^@trickstarr\/sdk$/, /^ajv\/dist\/2020\.js$/, /^ajv-formats$/, /^node:(fs|util)$/],
      within: ['packages/provider-testing/src'],
    };
  }
  if (top === 'apps' && name === 'web' && folder === 'src') {
    return {
      layer: 'web UI',
      bare: [/^vue(-router)?$/, /^@lucide\/vue$/, /^primevue\/[a-z]+$/],
      // The DTOs of the server. Its code never gets into the browser.
      types: [/^@trickstarr\/server\/contract$/],
      within: ['apps/web/src'],
      // Pages that are loaded when they are opened. They are files of the same build.
      lazy: file === 'apps/web/src/router.ts',
    };
  }
  if (top === 'apps' && name === 'server' && folder === 'src') {
    const src = 'apps/server/src';
    const inside = (...layers) => layers.map((layer) => `${src}/${layer}`);
    switch (rest.length === 0 ? undefined : rest[0]) {
      case 'domain':
        return { layer: 'domain', bare: [/^@trickstarr\/sdk$/], within: inside('domain') };
      case 'application':
        return {
          layer: 'application',
          bare: [/^@trickstarr\/sdk$/, /^node:util$/],
          within: inside('domain', 'application'),
        };
      case 'infrastructure':
        if (rest[1] === 'plugin-sources') {
          // Handles foreign archives in memory: no files, processes, sockets or module loading.
          return {
            layer: 'plugin source',
            bare: [/^@trickstarr\/sdk$/, /^zod$/, /^node:(stream|stream\/promises|zlib)$/],
            within: inside('domain', 'application', 'infrastructure'),
          };
        }
        return {
          layer: 'infrastructure',
          bare: [
            /^@trickstarr\/sdk$/,
            /^node:/,
            /^(pino|yaml|zod|ajv-formats)$/,
            /^ajv\/dist\/2020\.js$/,
            // Only the shared scraper drives a browser.
            ...(rest[1] === 'scraper' ? [/^playwright-core$/, /^@ghostery\/adblocker$/] : []),
            // Only the cache talks to Redis.
            ...(rest[1] === 'cache' ? [/^@redis\/client$/] : []),
          ],
          within: inside('domain', 'application', 'infrastructure'),
          // The one place that runs external code, after it has been verified.
          dynamic: file === `${src}/infrastructure/plugins/import-artifact.ts`,
        };
      case 'api':
        return {
          layer: 'API',
          bare: [
            /^@trickstarr\/sdk$/,
            /^fastify$/,
            /^zod$/,
            /^node:crypto$/,
            // Only one file compiles the serializers.
            ...(rest[1] === 'serializers.ts' ? [/^@fastify\/fast-json-stringify-compiler$/] : []),
            // Only one file describes and documents the API.
            ...(rest[1] === 'docs.ts' ? [/^@fastify\/swagger(-ui)?$/] : []),
          ],
          within: inside('domain', 'application', 'api'),
        };
      default: {
        // Files directly in src wire the layers together.
        const registers = file === `${src}/composition-root.ts`;
        return {
          layer: 'server wiring',
          bare: [
            /^@trickstarr\/sdk$/,
            /^(fastify|pino)$/,
            ...(registers ? [/^@trickstarr\/provider-(?!testing$)[a-z0-9-]+$/] : []),
          ],
          within: [src],
        };
      }
    }
  }
  return undefined;
}

const SRC = 'apps/server/src';
const PUBLIC = `${SRC}/index.ts`;
const ROOT = `${SRC}/composition-root.ts`;
const REGISTRATION = `${SRC}/application/provider-registry.ts`;
const EXECUTABLES = `${SRC}/application/execution/executable-providers.ts`;
const CALLS = `${SRC}/application/provider-calls.ts`;
const CREATE_EXECUTOR = `${SRC}/application/execution/create-executor.ts`;
const IN_PROCESS = `${SRC}/infrastructure/execution/in-process-executor.ts`;
const CONTEXT = `${SRC}/application/provider-context.ts`;
const PLUGIN_LOADER = `${SRC}/infrastructure/plugins/directory-provider-loader.ts`;
const STATIC_LOADER = `${SRC}/infrastructure/static-provider-loader.ts`;
const IMPORTER = `${SRC}/infrastructure/plugins/import-artifact.ts`;

/**
 * Server modules that lead to a provider's code, and the only files that may import them (ADR 013).
 * With `names`, only these exports are restricted; importing the module as a whole counts too,
 * because it would include them.
 */
const RESTRICTED = [
  {
    module: '@trickstarr/sdk',
    names: ['Provider', 'defineProvider'],
    files: [REGISTRATION, EXECUTABLES, STATIC_LOADER],
  },
  { module: '@trickstarr/sdk', names: ['ProviderContext'], files: [CONTEXT, IN_PROCESS] },
  { module: EXECUTABLES, files: [REGISTRATION] },
  {
    module: REGISTRATION,
    names: ['registerProviders', 'ProviderRegistration'],
    files: [ROOT, IN_PROCESS, PUBLIC],
  },
  {
    module: `${SRC}/application/ports.ts`,
    names: ['ProviderLoader', 'ProviderCandidate'],
    files: [REGISTRATION, PLUGIN_LOADER, STATIC_LOADER, ROOT, PUBLIC],
  },
  { module: CONTEXT, files: [IN_PROCESS, ROOT, PUBLIC] },
  {
    module: `${SRC}/application/execution/provider-executor.ts`,
    names: ['ProviderExecutor'],
    files: [CREATE_EXECUTOR, IN_PROCESS, CALLS, PUBLIC],
  },
  { module: CREATE_EXECUTOR, files: [IN_PROCESS, PUBLIC] },
  { module: IN_PROCESS, files: [ROOT, PUBLIC] },
  { module: PLUGIN_LOADER, files: [ROOT, PUBLIC] },
  { module: STATIC_LOADER, files: [PUBLIC] },
  { module: IMPORTER, files: [PLUGIN_LOADER] },
  // One admission policy, and no scheduler besides it and the one of the network governor.
  { module: CALLS, names: ['createProviderCalls'], files: [ROOT, PUBLIC] },
  {
    module: `${SRC}/application/network/scheduler.ts`,
    names: ['createScheduler'],
    files: [CALLS, `${SRC}/application/network/governor.ts`],
  },
  // For consumers of the package. From inside, it would lead around everything above.
  { module: PUBLIC, files: [] },
];

/** The names an import, export or import type takes from a module. `undefined` is all of them. */
function namesOf(node) {
  if (node.type === 'TSImportType') {
    let name = node.qualifier;
    while (name?.type === 'TSQualifiedName') name = name.left;
    return name ? [name.name] : undefined;
  }
  if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration') return undefined;
  const names = [];
  for (const specifier of node.specifiers) {
    if (specifier.type === 'ImportNamespaceSpecifier') return undefined;
    const name = specifier.type === 'ExportSpecifier' ? specifier.local : specifier.imported;
    // A default import has no name; no module of the server has a default export.
    if (name) names.push(name.name ?? name.value);
  }
  return names;
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      forbidden: 'The {{layer}} layer may not import "{{specifier}}".',
      dynamic: 'The {{layer}} layer may not load modules dynamically.',
      execution:
        '"{{what}}" leads to provider code. Call providers through ProviderCalls (ADR 013).',
    },
  },
  create(context) {
    const path = relative(context.cwd, context.filename).split(sep).join('/');
    const policy = policyFor(path);
    if (policy === undefined) return {};
    const { layer, bare, within, types = [], dynamic = false, lazy = false } = policy;

    /** The module's file, or its specifier if it is a package. */
    const target = (specifier) =>
      specifier.startsWith('.')
        ? relative(context.cwd, resolve(dirname(context.filename), specifier))
            .split(sep)
            .join('/')
            .replace(/\.js$/, '.ts')
        : specifier;
    const allowed = (node, specifier) => {
      const onlyTypes = node.importKind === 'type' || node.exportKind === 'type';
      if (onlyTypes && types.some((pattern) => pattern.test(specifier))) return true;
      if (!specifier.startsWith('.')) return bare.some((pattern) => pattern.test(specifier));
      const file = target(specifier);
      return within.some((directory) => file === directory || file.startsWith(`${directory}/`));
    };
    const checkExecution = (node, specifier) => {
      if (!path.startsWith(`${SRC}/`)) return;
      const module = target(specifier);
      const taken = namesOf(node);
      for (const { module: restricted, names, files } of RESTRICTED) {
        if (module !== restricted || files.includes(path)) continue;
        if (names === undefined || taken === undefined) {
          context.report({ node, messageId: 'execution', data: { what: specifier } });
        } else {
          for (const what of taken.filter((name) => names.includes(name))) {
            context.report({ node, messageId: 'execution', data: { what } });
          }
        }
      }
    };
    const check = (node, source) => {
      if (source === null || source === undefined) return;
      if (source.type !== 'Literal' || typeof source.value !== 'string') {
        context.report({ node, messageId: 'dynamic', data: { layer } });
      } else if (!allowed(node, source.value)) {
        context.report({ node, messageId: 'forbidden', data: { layer, specifier: source.value } });
      } else {
        checkExecution(node, source.value);
      }
    };

    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => {
        if (lazy) check(node, node.source);
        else if (!dynamic) context.report({ node, messageId: 'dynamic', data: { layer } });
      },
      TSImportType: (node) => check(node, node.source ?? node.argument?.literal),
      TSExternalModuleReference: (node) => check(node, node.expression),
      "CallExpression[callee.name='require']": (node) => check(node, node.arguments[0]),
    };
  },
};
