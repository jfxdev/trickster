// Enforces the package dependency graph, exact versions and the ban on install scripts.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');

const POLICY = {
  'apps/server': {
    dependencies: [
      '@fastify/fast-json-stringify-compiler',
      '@fastify/swagger',
      '@fastify/swagger-ui',
      '@ghostery/adblocker',
      '@redis/client',
      '@trickstarr/sdk',
      'ajv',
      'ajv-formats',
      'fastify',
      'pino',
      'playwright-core',
      'yaml',
      'zod',
    ],
    devDependencies: ['@trickstarr/provider-mock', '@trickstarr/provider-testing'],
  },
  'apps/web': {
    dependencies: ['@lucide/vue', 'primevue', 'vue', 'vue-router'],
    devDependencies: [
      '@trickstarr/provider-testing',
      '@trickstarr/sdk',
      '@trickstarr/server',
      '@vitejs/plugin-vue',
      'axe-core',
      'happy-dom',
      'playwright-core',
      'vite',
      'vue-tsc',
    ],
  },
  'packages/sdk': { dependencies: ['semver', 'zod'], devDependencies: ['@types/semver'] },
  'packages/provider-testing': {
    dependencies: ['@trickstarr/sdk', 'ajv', 'ajv-formats'],
    devDependencies: [],
  },
};
// Every provider gets the same, narrow set.
const PROVIDER_POLICY = {
  dependencies: ['@trickstarr/sdk', 'zod'],
  devDependencies: ['@trickstarr/provider-testing'],
};
const EXACT = /^(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?|workspace:\*)$/;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
const problems = [];

function packagesIn(folder) {
  if (!existsSync(join(root, folder))) return [];
  return readdirSync(join(root, folder), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${folder}/${entry.name}`);
}

function inspect(path) {
  const manifest = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
  const where = path === '.' ? 'root' : path;
  const policy = path.startsWith('providers/') ? PROVIDER_POLICY : POLICY[path];
  if (path !== '.' && policy === undefined) {
    problems.push(`${where}: package has no dependency policy`);
  }
  for (const script of INSTALL_SCRIPTS) {
    if (manifest.scripts?.[script] !== undefined) {
      problems.push(`${where}: install script "${script}" is not allowed`);
    }
  }
  for (const section of ['peerDependencies', 'optionalDependencies']) {
    if (manifest[section] !== undefined) problems.push(`${where}: "${section}" is not allowed`);
  }
  for (const section of ['dependencies', 'devDependencies']) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      if (!EXACT.test(version)) {
        problems.push(`${where}: "${name}" must use an exact version, not "${version}"`);
      }
      if (policy !== undefined && !policy[section].includes(name)) {
        problems.push(`${where}: "${name}" is not allowed in ${section}`);
      }
    }
  }
}

for (const path of ['.', ...['apps', 'packages', 'providers'].flatMap(packagesIn)]) inspect(path);

const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
if (!/^onlyBuiltDependencies: \[\]$/m.test(workspace)) {
  problems.push('pnpm-workspace.yaml: no dependency may be allowed to run build scripts');
}
if (!/^strictDepBuilds: true$/m.test(workspace)) {
  problems.push('pnpm-workspace.yaml: "strictDepBuilds" must stay enabled');
}
const lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
if (/resolution: \{[^}]*(tarball|repo|type: git)/.test(lockfile)) {
  problems.push('pnpm-lock.yaml: only registry packages are allowed');
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('Dependency policy: ok');
