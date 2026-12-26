import { isExactVersion, providerIdSchema } from '@trickstarr/sdk';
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
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';

export const LEGACY_LOCKFILE_VERSION = 1;
export const LOCKFILE_SCHEMA_VERSION = 2;
export type LockfileVersion = typeof LEGACY_LOCKFILE_VERSION | typeof LOCKFILE_SCHEMA_VERSION;
const ARTIFACT_LAYOUT = 'versioned-digests';
const MAX_GENERATION = 999_999_999_999_999;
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

const lockfileFields = {
  mode: z.enum(['managed', 'declarative']),
  plugins: z
    .array(pluginSchema)
    .max(PLUGIN_STORE_CEILINGS.maxPlugins)
    .refine((plugins) => unique(plugins.map(({ id }) => id)), 'duplicate plugin ID'),
};
const lockfileSchema = z.discriminatedUnion('schemaVersion', [
  z.strictObject({ schemaVersion: z.literal(LEGACY_LOCKFILE_VERSION), ...lockfileFields }),
  z.strictObject({
    schemaVersion: z.literal(LOCKFILE_SCHEMA_VERSION),
    artifactLayout: z.literal(ARTIFACT_LAYOUT),
    ...lockfileFields,
  }),
]);

export interface Lockfile {
  readonly state: PluginState;
  readonly version: LockfileVersion;
}

const invalid = (message: string): PluginManagementError =>
  new PluginManagementError('LOCKFILE_INVALID', message);

function validate(value: unknown): Lockfile {
  const parsed = lockfileSchema.safeParse(value);
  if (!parsed.success) {
    // Paths only. The values may be anything.
    const places = parsed.error.issues.slice(0, 5).map(({ path }) => path.join('.') || 'file');
    throw invalid(`the lockfile is invalid at ${[...new Set(places)].join(', ')}`);
  }
  return { state: { plugins: parsed.data.plugins }, version: parsed.data.schemaVersion };
}

/**
 * Reads a lockfile, or explains why it cannot be used. Nothing is ever skipped or repaired: state
 * that this version does not understand has to stay as it is.
 */
export function readLockfileState(
  bytes: Uint8Array,
  expectedMode: PluginStoreMode = 'managed',
): Lockfile {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Parser messages quote the file, so they are not passed on.
  }
  if (typeof value !== 'object' || value === null) throw invalid('the lockfile is not JSON');
  const { schemaVersion, mode, artifactLayout } = value as {
    readonly schemaVersion?: unknown;
    readonly mode?: unknown;
    readonly artifactLayout?: unknown;
  };
  // Checked first, because nothing else about another version is known. Migrations start here.
  if (
    Number.isSafeInteger(schemaVersion) &&
    schemaVersion !== LEGACY_LOCKFILE_VERSION &&
    schemaVersion !== LOCKFILE_SCHEMA_VERSION
  ) {
    throw new PluginManagementError(
      'LOCKFILE_UNSUPPORTED',
      `the lockfile has schema version ${String(schemaVersion)}, this server supports ${String(LEGACY_LOCKFILE_VERSION)} and ${String(LOCKFILE_SCHEMA_VERSION)}`,
    );
  }
  if (typeof mode === 'string' && mode !== expectedMode) {
    throw new PluginManagementError(
      'LOCKFILE_UNSUPPORTED',
      'the lockfile belongs to another way of managing plugins',
    );
  }
  if (
    schemaVersion === LOCKFILE_SCHEMA_VERSION &&
    typeof artifactLayout === 'string' &&
    artifactLayout !== ARTIFACT_LAYOUT
  ) {
    throw new PluginManagementError('LOCKFILE_UNSUPPORTED', 'the artifact layout is unsupported');
  }
  return validate(value);
}

export function parseLockfile(bytes: Uint8Array, mode: PluginStoreMode = 'managed'): PluginState {
  return readLockfileState(bytes, mode).state;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Equal states give equal bytes: fixed key order, and entries ordered by ID and version. */
export function serializeLockfile(
  state: PluginState,
  mode: PluginStoreMode = 'managed',
  schemaVersion: LockfileVersion = LEGACY_LOCKFILE_VERSION,
): Buffer {
  const layout =
    schemaVersion === LOCKFILE_SCHEMA_VERSION ? { artifactLayout: ARTIFACT_LAYOUT } : {};
  const {
    state: { plugins },
  } = validate({ schemaVersion, ...layout, mode, plugins: state.plugins });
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
    schemaVersion,
    ...layout,
    mode,
    plugins: plugins.toSorted((a, b) => byText(a.id, b.id)).map(plugin),
  };
  const bytes = Buffer.from(`${JSON.stringify(content, null, 2)}\n`);
  if (bytes.length > MAX_LOCKFILE_BYTES) throw invalid('the lockfile is too large');
  return bytes;
}
