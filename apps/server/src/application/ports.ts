import type {
  JsonObject,
  Logger,
  ProviderManifest,
  ScopedCache,
  ScopedScraper,
} from '@trickster/sdk';

/** A provider that has been found but not yet executed. */
export interface ProviderCandidate {
  /** Where it came from, for operator messages. */
  readonly origin: string;
  /** Declared manifest, readable without running provider code. */
  readonly manifest: unknown;
  load(): Promise<unknown>;
}

export interface ProviderLoader {
  discover(): Promise<readonly ProviderCandidate[]>;
}

export type ConfigResult =
  | { readonly ok: true; readonly value: JsonObject }
  | { readonly ok: false; readonly issues: readonly string[] };

export interface ConfigValidator {
  validate(schema: JsonObject, config: unknown): ConfigResult;
}

export interface ScraperFactory {
  create(
    manifest: ProviderManifest,
    call: { readonly signal: AbortSignal; readonly deadline: number },
  ): ScopedScraper;
}

export interface CacheFactory {
  create(manifest: ProviderManifest): ScopedCache;
}

export type ProviderLoggerFactory = (providerId: string) => Logger;
