import {
  PROVIDER_ERROR_CODES,
  type Artifact,
  type ProviderHealth,
  type ProviderManifest,
  type ReleaseRef,
  type RetryHint,
  type SearchPage,
  type SearchQuery,
} from '@trickster/sdk';

/** Failures the application finds itself, next to those a provider may declare. */
export const EXECUTION_ERROR_CODES = [
  ...PROVIDER_ERROR_CODES,
  'UNKNOWN_PROVIDER',
  'PROVIDER_DISABLED',
  /** The provider is loaded, but in another version than the one asked for. */
  'VERSION_MISMATCH',
  /** The provider is leaving service or has left it. Also ends calls that outlast a drain. */
  'PROVIDER_STOPPED',
  /** The provider returned something that breaks the SDK contract. */
  'INVALID_OUTPUT',
] as const;

export type ExecutionErrorCode = (typeof EXECUTION_ERROR_CODES)[number];

/**
 * How long running calls may go on once their provider, or the service, is to stop. Leaves room for the
 * browser to close within the process's shutdown limit.
 */
export const DRAIN_GRACE_MS = 5000;

/** Names exactly one provider release. A `ProviderManifest` is one too. */
export interface ProviderIdentity {
  readonly id: string;
  readonly version: string;
}

export interface ExecutionOptions {
  readonly signal: AbortSignal;
  /**
   * Time left for this call, at most a minute. Zero or less yields `TIMEOUT` without running the
   * provider.
   */
  readonly timeoutMs: number;
}

/** Plain data, so that it can cross a process boundary. */
export interface ExecutionFailure {
  readonly code: ExecutionErrorCode;
  /** Written by the application. Text from a provider only goes to the log. */
  readonly message: string;
  readonly retry?: RetryHint;
}

export type ExecutionOutcome<T> =
  | { readonly ok: true; readonly provider: ProviderIdentity; readonly value: T }
  | { readonly ok: false; readonly provider: ProviderIdentity; readonly error: ExecutionFailure };

/**
 * Whether a provider accepts calls. This says nothing about its source, whose health the network
 * governor tracks, nor about the service, which reports liveness and readiness.
 */
export type ProviderLifecycle = 'ready' | 'draining' | 'stopped' | 'disabled';

export interface ProviderStatus {
  readonly manifest: ProviderManifest;
  readonly lifecycle: ProviderLifecycle;
  /** Calls whose outcome is still awaited. */
  readonly active: number;
  /** Calls that were given up, but whose provider code has not returned. */
  readonly abandoned: number;
}

/**
 * The only way the application runs provider code. One call is one unit of work: no retries,
 * queueing, caching or fan-out. An executor is ready as soon as it has been created.
 *
 * `search`, `resolve` and `health` **never reject**. A value has been validated against the SDK's
 * schemas and is a copy the provider cannot change. Once a call has been cancelled, has timed out or
 * has been stopped, whatever the provider still returns is ignored.
 */
export interface ProviderExecutor {
  /** Every registered provider, in registration order, including disabled ones. */
  providers(): readonly ProviderStatus[];
  search(
    provider: ProviderIdentity,
    query: SearchQuery,
    options: ExecutionOptions,
  ): Promise<ExecutionOutcome<SearchPage>>;
  resolve(
    provider: ProviderIdentity,
    ref: ReleaseRef,
    options: ExecutionOptions,
  ): Promise<ExecutionOutcome<Artifact>>;
  /** The provider's own probe. */
  health(
    provider: ProviderIdentity,
    options: ExecutionOptions,
  ): Promise<ExecutionOutcome<ProviderHealth>>;
  /**
   * Refuses new calls to one provider, lets running ones finish within `graceMs`, then ends them
   * with `PROVIDER_STOPPED`. It stays stopped until restart. Rejects with `UNKNOWN_PROVIDER`.
   */
  drain(providerId: string, graceMs: number): Promise<void>;
  /** Drains every provider at once. */
  close(graceMs: number): Promise<void>;
}
