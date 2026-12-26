import { isProviderError, type RetryHint } from '@trickstarr/sdk';
import { InvalidOutput } from './output.js';
import type { ExecutionErrorCode, ExecutionFailure } from './provider-executor.js';

const ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'ProviderError',
]);

const MESSAGES: Readonly<Record<ExecutionErrorCode, string>> = {
  RATE_LIMITED: 'The source limits the rate of requests',
  CHALLENGE_REQUIRED: 'The source asked for a challenge',
  ACCESS_DENIED: 'The source denied access',
  TIMEOUT: 'The call did not finish in time',
  UNAVAILABLE: 'The source is unavailable',
  INVALID_CURSOR: 'The cursor is not valid',
  CANCELLED: 'The call was cancelled',
  INVALID_QUERY: 'The provider does not accept the query',
  UNSUPPORTED_CAPABILITY: 'The provider does not support this',
  INVALID_REFERENCE: 'The reference is not valid',
  EXPIRED_REFERENCE: 'The reference has expired',
  NOT_FOUND: 'The source has no such release',
  PARSE_FAILED: 'The response of the source was not understood',
  INTERNAL: 'The provider failed',
  UNKNOWN_PROVIDER: 'Unknown provider',
  PROVIDER_DISABLED: 'The provider is disabled',
  VERSION_MISMATCH: 'Another version of the provider is loaded',
  PROVIDER_STOPPED: 'The provider is no longer in service',
  INVALID_OUTPUT: 'The provider returned an invalid result',
};

export function failure(code: ExecutionErrorCode, retry?: RetryHint): ExecutionFailure {
  return Object.freeze({
    code,
    message: MESSAGES[code],
    ...(retry === undefined ? {} : { retry: Object.freeze({ retryAfterMs: retry.retryAfterMs }) }),
  });
}

export interface Diagnosis {
  readonly failure: ExecutionFailure;
  /** For the provider's log only. */
  readonly reason: string;
}

/** Interprets whatever running a provider threw, in a call that was not interrupted. */
export function diagnose(error: unknown): Diagnosis {
  // Even `instanceof` can throw, for example on a revoked proxy.
  try {
    if (error instanceof InvalidOutput) {
      return { failure: failure('INVALID_OUTPUT'), reason: error.message };
    }
    if (isProviderError(error)) {
      // Taken at its word, this would look as if the client had gone away.
      return error.code === 'CANCELLED'
        ? { failure: failure('INTERNAL'), reason: 'reported a cancellation nobody asked for' }
        : { failure: failure(error.code, error.retry), reason: 'provider reported a typed error' };
    }
    // The message of an unexpected error may contain anything, such as a page.
    const name = error instanceof Error ? error.name : undefined;
    const reason =
      name === undefined
        ? 'threw a non-error'
        : ERROR_NAMES.has(name)
          ? `threw ${name}`
          : 'threw an error';
    return { failure: failure('INTERNAL'), reason };
  } catch {
    return { failure: failure('INTERNAL'), reason: 'threw an unreadable error' };
  }
}
