import { isDeepStrictEqual } from 'node:util';
import {
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type JsonObject,
  type Logger,
  type Provider,
  type ProviderManifest,
} from '@trickster/sdk';
import { AppError } from '../domain/errors.js';
import type { ConfigValidator, ProviderCandidate, ProviderLoader } from './ports.js';

export interface ProviderSettings {
  readonly enabled: boolean;
  /** Higher goes first among otherwise equal releases of a search. 0 unless set. */
  readonly priority?: number;
  readonly config?: unknown;
}

export interface EnabledProvider {
  readonly enabled: true;
  readonly manifest: ProviderManifest;
  readonly provider: Provider;
  readonly config: JsonObject;
}

export interface DisabledProvider {
  readonly enabled: false;
  readonly manifest: ProviderManifest;
}

export type RegisteredProvider = EnabledProvider | DisabledProvider;

export interface ProviderRegistry {
  list(): readonly RegisteredProvider[];
  /** Returns an enabled provider or throws `UNKNOWN_PROVIDER` or `PROVIDER_DISABLED`. */
  require(id: string): EnabledProvider;
}

export interface RegistryOptions {
  readonly loader: ProviderLoader;
  readonly settings: Readonly<Record<string, ProviderSettings>>;
  readonly validator: ConfigValidator;
  readonly logger: Logger;
  readonly sdkVersion?: string;
}

interface Admitted {
  readonly candidate: ProviderCandidate;
  readonly manifest: ProviderManifest;
  /** Set for enabled providers only. */
  readonly config: JsonObject | undefined;
}

function reject(issues: readonly string[]): never {
  throw new AppError('PROVIDERS_INVALID', 'Provider registration failed', issues);
}

/** Checks everything that can be checked without executing provider code. */
function admit(candidates: readonly ProviderCandidate[], options: RegistryOptions): Admitted[] {
  const { settings, validator, sdkVersion = SDK_VERSION } = options;
  const issues: string[] = [];
  const admitted: Admitted[] = [];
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

function isProvider(value: unknown): value is Provider {
  if (typeof value !== 'object' || value === null) return false;
  const methods = value as Partial<Record<keyof Provider, unknown>>;
  return (['search', 'resolve', 'health'] as const).every(
    (name) => typeof methods[name] === 'function',
  );
}

async function instantiate({ candidate, manifest, config }: Admitted): Promise<RegisteredProvider> {
  if (config === undefined) return Object.freeze({ enabled: false, manifest });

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
  return Object.freeze({ enabled: true, manifest, provider: loaded, config });
}

export async function createProviderRegistry(options: RegistryOptions): Promise<ProviderRegistry> {
  const admitted = admit(await options.loader.discover(), options);
  const entries = new Map<string, RegisteredProvider>();
  for (const item of admitted) {
    const entry = await instantiate(item);
    const { id, deprecation } = entry.manifest;
    if (entry.enabled && deprecation !== undefined) {
      options.logger.warn('provider is deprecated', {
        providerId: id,
        since: deprecation.since,
        replacementId: deprecation.replacementId ?? null,
      });
    }
    entries.set(id, entry);
  }
  const all = Object.freeze([...entries.values()]);

  return Object.freeze({
    list: () => all,
    require: (id: string) => {
      const entry = entries.get(id);
      if (entry === undefined) throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
      if (!entry.enabled) throw new AppError('PROVIDER_DISABLED', 'The provider is disabled');
      return entry;
    },
  });
}
