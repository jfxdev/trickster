import type {
  JsonObject,
  Logger,
  ProviderManifest,
  ScopedCache,
  ScopedScraper,
} from '@trickstarr/sdk';

/** Describes a provider without importing its code. */
export interface ProviderDescription {
  /** Where it came from, for operator messages. */
  readonly origin: string;
  /** Declared manifest, readable without running provider code. */
  readonly manifest: unknown;
}

/** A provider that has been found but not yet executed. */
export interface ProviderCandidate extends ProviderDescription {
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

/** Fingerprints of content, as lower-case hexadecimal unless named otherwise. */
export interface ContentHasher {
  sha1(bytes: Uint8Array): string;
  sha256(bytes: Uint8Array): string;
  sha512(bytes: Uint8Array): string;
  /** The same as `sha256`, as 32 bytes. Fast for short input. */
  readonly sha256Bytes: (bytes: Uint8Array) => Uint8Array;
}

/** Keyed cryptography. The keys stay in the infrastructure. */
export interface TokenSealer {
  /** Makes a token that only this service can read or change. */
  seal(text: string): string;
  /** `undefined` for anything that was not sealed with the current key. */
  open(token: string): string | undefined;
  /** A stable fingerprint, 43 characters long, that does not reveal the text. */
  digest(text: string): string;
}

/** A file that is served as it is. */
export interface StaticAsset {
  readonly body: Buffer;
  /** Absent if compressing gains nothing. */
  readonly gzip?: Buffer;
  readonly contentType: string;
  /** Whether the name changes with the content, so that browsers may keep the file for good. */
  readonly immutable: boolean;
}

/** A fixed set of files, all known at startup. */
export interface StaticAssets {
  /** By path relative to the root, such as `assets/index.js`. Never looks at the file system. */
  find(path: string): StaticAsset | undefined;
}

/** What this process uses. Child processes, such as the browser, are not part of it. */
export interface ProcessStats {
  read(): {
    readonly cpuSeconds: number;
    readonly residentBytes: number;
    readonly heapUsedBytes: number;
    /** Epoch milliseconds. */
    readonly startedAt: number;
  };
}

/** A keyed fingerprint. Only this service can compute one, and nobody can turn it back. */
export interface KeyedDigest {
  /** 64 lower-case hexadecimal characters. */
  of(text: string): string;
  /** Whether `candidate` is the digest of `text`. Takes the same time whatever the answer. */
  matches(text: string, candidate: string): boolean;
}
