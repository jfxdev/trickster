import { isExactVersion, providerIdSchema } from '@trickster/sdk';
import { z } from 'zod';
import {
  MAX_SDK_RANGE_LENGTH,
  MAX_VERSION_LENGTH,
} from '../../application/plugins/inspect-package.js';
import {
  MAX_ARTIFACT_BYTES,
  MAX_MANIFEST_BYTES,
  PLUGIN_STORE_CEILINGS,
} from '../../application/plugins/settings.js';
import {
  isPluginProvenance,
  PluginManagementError,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginProvenance,
  type PluginState,
} from '../../domain/managed-plugin.js';

import { MAX_GENERATION } from './lease.js';

export const LOCKFILE_SCHEMA_VERSION = 1;
/** Who decides about the desired state. Other ways of managing plugins must not take over silently. */
const MODE = 'managed';
export const MAX_LOCKFILE_BYTES = 4 * 1024 * 1024;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const versionSchema = z.string().max(MAX_VERSION_LENGTH).refine(isExactVersion);

const installedVersionSchema = z.strictObject({
  version: versionSchema,
  generation: z.int().min(1).max(MAX_GENERATION),
  sdk: z.string().min(1).max(MAX_SDK_RANGE_LENGTH),
  manifestSha256: digestSchema,
  artifactSha256: digestSchema,
  manifestBytes: z.int().min(1).max(MAX_MANIFEST_BYTES),
  artifactBytes: z.int().min(1).max(MAX_ARTIFACT_BYTES),
  source: z.custom<PluginProvenance>(isPluginProvenance),
  installedAt: z.iso.datetime(),
});

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const pluginSchema = z
  .strictObject({
    id: providerIdSchema,
    enabled: z.boolean(),
    desiredVersion: versionSchema,
    previousVersion: versionSchema.nullable(),
    versions: z
      .array(installedVersionSchema)
      .min(1)
      .max(PLUGIN_STORE_CEILINGS.maxVersionsPerPlugin)
      .refine((versions) => unique(versions.map(({ version }) => version)), 'duplicate version'),
  })
  .refine(
    ({ desiredVersion, previousVersion, versions }) => {
      const installed = versions.map(({ version }) => version);
      return (
        installed.includes(desiredVersion) &&
        (previousVersion === null ||
          (previousVersion !== desiredVersion && installed.includes(previousVersion)))
      );
    },
    { error: 'refers to a version that is not installed', path: ['desiredVersion'] },
  );

const lockfileSchema = z.strictObject({
  schemaVersion: z.literal(LOCKFILE_SCHEMA_VERSION),
  mode: z.literal(MODE),
  plugins: z
    .array(pluginSchema)
    .max(PLUGIN_STORE_CEILINGS.maxPlugins)
    .refine((plugins) => unique(plugins.map(({ id }) => id)), 'duplicate plugin ID'),
});

const invalid = (message: string): PluginManagementError =>
  new PluginManagementError('LOCKFILE_INVALID', message);

function validate(value: unknown): PluginState {
  const parsed = lockfileSchema.safeParse(value);
  if (!parsed.success) {
    // Paths only. The values may be anything.
    const places = parsed.error.issues.slice(0, 5).map(({ path }) => path.join('.') || 'file');
    throw invalid(`the lockfile is invalid at ${[...new Set(places)].join(', ')}`);
  }
  return { plugins: parsed.data.plugins };
}

/**
 * Reads a lockfile, or explains why it cannot be used. Nothing is ever skipped or repaired: state
 * that this version does not understand has to stay as it is.
 */
export function parseLockfile(bytes: Uint8Array): PluginState {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Parser messages quote the file, so they are not passed on.
  }
  if (typeof value !== 'object' || value === null) throw invalid('the lockfile is not JSON');
  const { schemaVersion, mode } = value as { readonly schemaVersion?: unknown; mode?: unknown };
  // Checked first, because nothing else about another version is known. Migrations start here.
  if (Number.isSafeInteger(schemaVersion) && schemaVersion !== LOCKFILE_SCHEMA_VERSION) {
    throw new PluginManagementError(
      'LOCKFILE_UNSUPPORTED',
      `the lockfile has schema version ${String(schemaVersion)}, this server supports ${String(LOCKFILE_SCHEMA_VERSION)}`,
    );
  }
  if (typeof mode === 'string' && mode !== MODE) {
    throw new PluginManagementError(
      'LOCKFILE_UNSUPPORTED',
      'the lockfile belongs to another way of managing plugins',
    );
  }
  return validate(value);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Equal states give equal bytes: fixed key order, and entries ordered by ID and version. */
export function serializeLockfile(state: PluginState): Buffer {
  const { plugins } = validate({
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    mode: MODE,
    plugins: state.plugins,
  });
  const orderedSource = (source: PluginProvenance): object =>
    Object.fromEntries(
      Object.entries(source).sort(([a], [b]) =>
        a === 'type' ? -1 : b === 'type' ? 1 : byText(a, b),
      ),
    );
  // Written out, so that the order does not depend on how an object was built.
  const version = (entry: InstalledVersion): object => ({
    version: entry.version,
    generation: entry.generation,
    sdk: entry.sdk,
    manifestSha256: entry.manifestSha256,
    artifactSha256: entry.artifactSha256,
    manifestBytes: entry.manifestBytes,
    artifactBytes: entry.artifactBytes,
    source: orderedSource(entry.source),
    installedAt: entry.installedAt,
  });
  const plugin = (entry: ManagedPlugin): object => ({
    id: entry.id,
    enabled: entry.enabled,
    desiredVersion: entry.desiredVersion,
    previousVersion: entry.previousVersion,
    versions: entry.versions.toSorted((a, b) => byText(a.version, b.version)).map(version),
  });
  const content = {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    mode: MODE,
    plugins: plugins.toSorted((a, b) => byText(a.id, b.id)).map(plugin),
  };
  return Buffer.from(`${JSON.stringify(content, null, 2)}\n`);
}
