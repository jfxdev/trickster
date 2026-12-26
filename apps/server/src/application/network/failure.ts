import { ProviderError, type ProviderErrorCode, type RetryHint } from '@trickstarr/sdk';

/** What one outcome says about the health of a source. */
export type Impact = 'success' | 'failure' | 'neutral' | 'rate-limited' | 'challenge' | 'denied';

const MAX_RETRY_AFTER_MS = 604_800_000;

export function retryHint(retryAfterMs: number): RetryHint {
  return { retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(retryAfterMs))) };
}

export interface SourceFailureOptions {
  readonly impact: Impact;
  /** Worth another attempt, if the request is idempotent. */
  readonly transient?: boolean;
  readonly retryAfterMs?: number | undefined;
  readonly cause?: unknown;
}

/** A failure of the source itself, as opposed to a refusal by our own policy. */
export class SourceFailure extends ProviderError {
  readonly impact: Impact;
  readonly transient: boolean;

  constructor(code: ProviderErrorCode, message: string, options: SourceFailureOptions) {
    const { retryAfterMs } = options;
    super(code, message, {
      cause: options.cause,
      ...(retryAfterMs === undefined ? {} : { retry: retryHint(retryAfterMs) }),
    });
    this.impact = options.impact;
    this.transient = options.transient ?? false;
  }
}

export function isTimeout(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'TimeoutError';
}

/** The error to report for an aborted signal. */
export function abortError(signal: AbortSignal): ProviderError {
  return isTimeout(signal)
    ? new ProviderError('TIMEOUT', 'The deadline elapsed')
    : new ProviderError('CANCELLED', 'The call was cancelled');
}

/** A timer that rejects as soon as the signal aborts. */
export function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
