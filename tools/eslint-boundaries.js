import { dirname, relative, resolve, sep } from 'node:path';

/**
 * Import policy per layer. `bare` lists the module specifiers a layer may import (anything else,
 * including Node built-ins and SDK deep paths, is rejected). `within` lists the directories that
 * relative imports must stay inside. `dynamic` permits `import()`.
 */
function policyFor(file) {
  const [top, name, folder, ...rest] = file.split('/');

  if (top === 'providers' && folder === 'src') {
    return {
      layer: `provider "${name}"`,
      bare: [/^@trickster\/sdk$/, /^zod$/],
      within: [`providers/${name}/src`],
    };
  }
  if (top === 'providers' && folder === 'tests') {
    return {
      layer: `tests of provider "${name}"`,
      bare: [/^@trickster\/sdk$/, /^@trickster\/provider-testing$/, /^vitest$/, /^zod$/],
      within: [`providers/${name}`],
    };
  }
  if (top === 'packages' && name === 'sdk' && folder === 'src') {
    return { layer: 'SDK', bare: [/^zod$/, /^semver\//], within: ['packages/sdk/src'] };
  }
  if (top === 'packages' && name === 'provider-testing' && folder === 'src') {
    return {
      layer: 'testing toolkit',
      bare: [/^@trickster\/sdk$/, /^ajv\/dist\/2020\.js$/, /^ajv-formats$/, /^node:(fs|util)$/],
      within: ['packages/provider-testing/src'],
    };
  }
  if (top === 'apps' && name === 'server' && folder === 'src') {
    const src = 'apps/server/src';
    const inside = (...layers) => layers.map((layer) => `${src}/${layer}`);
    switch (rest.length === 0 ? undefined : rest[0]) {
      case 'domain':
        return { layer: 'domain', bare: [/^@trickster\/sdk$/], within: inside('domain') };
      case 'application':
        return {
          layer: 'application',
          bare: [/^@trickster\/sdk$/, /^node:util$/],
          within: inside('domain', 'application'),
        };
      case 'infrastructure':
        return {
          layer: 'infrastructure',
          bare: [
            /^@trickster\/sdk$/,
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
          bare: [/^@trickster\/sdk$/, /^fastify$/, /^zod$/, /^node:crypto$/],
          within: inside('domain', 'application', 'api'),
        };
      default: {
        // Files directly in src wire the layers together.
        const registers = file === `${src}/composition-root.ts`;
        return {
          layer: 'server wiring',
          bare: [
            /^@trickster\/sdk$/,
            /^(fastify|pino)$/,
            ...(registers ? [/^@trickster\/provider-(?!testing$)[a-z0-9-]+$/] : []),
          ],
          within: [src],
        };
      }
    }
  }
  return undefined;
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      forbidden: 'The {{layer}} layer may not import "{{specifier}}".',
      dynamic: 'The {{layer}} layer may not load modules dynamically.',
    },
  },
  create(context) {
    const path = relative(context.cwd, context.filename).split(sep).join('/');
    const policy = policyFor(path);
    if (policy === undefined) return {};
    const { layer, bare, within, dynamic = false } = policy;

    const allowed = (specifier) => {
      if (!specifier.startsWith('.')) return bare.some((pattern) => pattern.test(specifier));
      const target = relative(context.cwd, resolve(dirname(context.filename), specifier))
        .split(sep)
        .join('/');
      return within.some((directory) => target === directory || target.startsWith(`${directory}/`));
    };
    const check = (node, source) => {
      if (source === null || source === undefined) return;
      if (source.type !== 'Literal' || typeof source.value !== 'string') {
        context.report({ node, messageId: 'dynamic', data: { layer } });
      } else if (!allowed(source.value)) {
        context.report({ node, messageId: 'forbidden', data: { layer, specifier: source.value } });
      }
    };

    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => {
        if (!dynamic) context.report({ node, messageId: 'dynamic', data: { layer } });
      },
      TSImportType: (node) => check(node, node.source ?? node.argument?.literal),
      TSExternalModuleReference: (node) => check(node, node.expression),
      "CallExpression[callee.name='require']": (node) => check(node, node.arguments[0]),
    };
  },
};
