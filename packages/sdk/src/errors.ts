import { z } from 'zod';

export const PROVIDER_ERROR_CODES = [
  'RATE_LIMITED',
  'CHALLENGE_REQUIRED',
  'ACCESS_DENIED',
  'TIMEOUT',
  'UNAVAILABLE',
  'INVALID_CURSOR',
  'CANCELLED',
  'INVALID_QUERY',
  'UNSUPPORTED_CAPABILITY',
  'INVALID_REFERENCE',
  'EXPIRED_REFERENCE',
  'NOT_FOUND',
  'PARSE_FAILED',
  'INTERNAL',
] as const;

export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

export const retryHintSchema = z
  .strictObject({ retryAfterMs: z.int().min(0).max(604_800_000) })
  .readonly();
export type RetryHint = z.output<typeof retryHintSchema>;

export interface ProviderErrorOptions {
  readonly retry?: RetryHint;
  readonly cause?: unknown;
}

/** The only error type a provider may surface. Never put secrets or raw pages in the message. */
export class ProviderError extends Error {
  override readonly name = 'ProviderError';
  readonly code: ProviderErrorCode;
  readonly retry: RetryHint | undefined;

  constructor(code: ProviderErrorCode, message: string, options: ProviderErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.retry = options.retry;
  }
}

/**
 * Structural check. A bundled plugin carries its own copy of `ProviderError`, so `instanceof`
 * does not work across the plugin boundary.
 */
export function isProviderError(value: unknown): value is ProviderError {
  if (!(value instanceof Error) || value.name !== 'ProviderError') return false;
  const { code, retry } = value as Partial<ProviderError>;
  return (
    PROVIDER_ERROR_CODES.some((known) => known === code) &&
    (retry === undefined || retryHintSchema.safeParse(retry).success)
  );
}
