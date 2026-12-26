import { isDeepStrictEqual } from 'node:util';
import {
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type JsonObject,
  type Logger,
  type Provider,
  type ProviderManifest,
} from '@trickstarr/sdk';
import { AppError } from '../domain/errors.js';
import type { ExecutableProvider, ExecutableProviders } from './execution/executable-providers.js';
import type {
  ConfigValidator,
  ProviderCandidate,
  ProviderDescription,
  ProviderLoader,
} from './ports.js';

export interface ProviderSettings {
  readonly enabled: boolean;
  /** Higher goes first among otherwise equal releases of a search. 0 unless set. */
  readonly priority?: number;
  readonly config?: unknown;
}

export interface EnabledProvider {
  readonly enabled: true;
  readonly manifest: ProviderManifest;
  /** May hold a credential of the operator. Do not publish or log it. */
  readonly config: JsonObject;
}

export interface DisabledProvider {
  readonly enabled: false;
  readonly manifest: ProviderManifest;
}

/** Describes a provider. Plain, frozen data: nothing in it can be called. */
export type RegisteredProvider = EnabledProvider | DisabledProvider;

export interface ProviderRegistry {
  /** In registration order. */
  list(): readonly RegisteredProvider[];
}

export interface ProviderRegistration {
  /** For everyone. */
  readonly registry: ProviderRegistry;
  /** For the executor only. */
  readonly executables: ExecutableProviders;
}

export interface RegistryOptions {
  readonly loader: ProviderLoader;
  readonly settings: Readonly<Record<string, ProviderSettings>>;
  readonly validator: ConfigValidator;
  readonly logger: Logger;
  readonly sdkVersion?: string;
}

interface Admitted<T> {
  readonly candidate: T;
  readonly manifest: ProviderManifest;
  /** Set for enabled providers only. */
  readonly config: JsonObject | undefined;
}

function reject(issues: readonly string[]): never {
  throw new AppError('PROVIDERS_INVALID', 'Provider registration failed', issues);
}

/** Checks everything that can be checked without executing provider code. */
function admit<T extends ProviderDescription>(
  candidates: readonly T[],
  options: Pick<RegistryOptions, 'settings' | 'validator' | 'sdkVersion'>,
): Admitted<T>[] {
  const { settings, validator, sdkVersion = SDK_VERSION } = options;
  const issues: string[] = [];
  const admitted: Admitted<T>[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const parsed = providerManifestSchema.safeParse(candidate.manifest);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join(', ');
      issues.push(`${candidate.origin}: invalid manifest (${detail})`);
      continue;
    }
    const manifest = parsed.data;
    const { id } = manifest;
    if (seen.has(id)) {
      issues.push(`${id}: duplicate provider ID (${candidate.origin})`);
      continue;
    }
    seen.add(id);
    if (!isSdkCompatible(manifest.sdk, sdkVersion)) {
      issues.push(`${id}: requires SDK "${manifest.sdk}", this server provides ${sdkVersion}`);
      continue;
    }

    const setting = Object.hasOwn(settings, id) ? settings[id] : undefined;
    let config: JsonObject | undefined;
    if (setting?.enabled === true) {
      const result = validator.validate(manifest.configSchema, setting.config ?? {});
      if (result.ok) config = result.value;
      else issues.push(`${id}: invalid configuration (${result.issues.join(', ')})`);
    }
    admitted.push({ candidate, manifest, config });
  }

  for (const id of Object.keys(settings)) {
    if (!seen.has(id)) issues.push(`${id}: configured but no such provider exists`);
  }
  if (issues.length > 0) reject(issues);
  return admitted;
}

/** Runs the same admission checks as startup without obtaining any executable provider. */
export function preflightProviders(
  descriptions: readonly ProviderDescription[],
  options: Pick<RegistryOptions, 'settings' | 'validator'>,
): void {
  admit(descriptions, options);
}

function isProvider(value: unknown): value is Provider {
  if (typeof value !== 'object' || value === null) return false;
  const methods = value as Partial<Record<keyof Provider, unknown>>;
  return (['search', 'resolve', 'health'] as const).every(
    (name) => typeof methods[name] === 'function',
  );
}

async function instantiate(
  { candidate, manifest }: Admitted<ProviderCandidate>,
  config: JsonObject,
): Promise<ExecutableProvider> {
  let loaded: unknown;
  try {
    loaded = await candidate.load();
  } catch (error) {
    return reject([`${manifest.id}: failed to load (${(error as Error).name})`]);
  }
  if (!isProvider(loaded)) {
    return reject([`${manifest.id}: does not implement search, resolve and health`]);
  }
  const actual = providerManifestSchema.safeParse(loaded.manifest);
  if (!actual.success || !isDeepStrictEqual(actual.data, manifest)) {
    return reject([`${manifest.id}: loaded manifest differs from the declared manifest`]);
  }
  return Object.freeze({ manifest, provider: loaded, config });
}

/** Checks every provider, loads the enabled ones, and keeps their code apart from their description. */
export async function registerProviders(options: RegistryOptions): Promise<ProviderRegistration> {
  const admitted = admit(await options.loader.discover(), options);
  const descriptions: RegisteredProvider[] = [];
  const executables = new Map<string, ExecutableProvider>();
  for (const item of admitted) {
    const { manifest, config } = item;
    const { id, deprecation } = manifest;
    if (config === undefined) {
      descriptions.push(Object.freeze({ enabled: false, manifest }));
      continue;
    }
    executables.set(id, await instantiate(item, config));
    descriptions.push(Object.freeze({ enabled: true, manifest, config }));
    if (deprecation !== undefined) {
      options.logger.warn('provider is deprecated', {
        providerId: id,
        since: deprecation.since,
        replacementId: deprecation.replacementId ?? null,
      });
    }
  }
  const all = Object.freeze(descriptions);
  return Object.freeze({
    registry: Object.freeze({ list: () => all }),
    executables: Object.freeze({ get: (id: string) => executables.get(id) }),
  });
}
