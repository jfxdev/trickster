import type { FastifyReply } from 'fastify';
import type { ProviderIdentity } from '../application/execution/provider-executor.js';
import type { ResolutionErrorCode, ResolutionFailure } from '../application/resolution/result.js';
import { AppError, type AppErrorCode } from '../domain/errors.js';
import type { AdminErrorCode } from './admin/errors.js';

/** Failures of the HTTP request itself. */
export const REQUEST_ERROR_CODES = [
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'TOO_MANY_REQUESTS',
  'OVERLOADED',
  'INTERNAL',
] as const;

/** Failures of the application that a client can run into. The others stop startup. */
const APPLICATION_STATUS = {
  INVALID_QUERY: 400,
  UNKNOWN_PROVIDER: 400,
  INVALID_CURSOR: 400,
  EXPIRED_CURSOR: 400,
  CURSOR_MISMATCH: 400,
  OVERLOADED: 503,
  UNAVAILABLE: 503,
  // Nobody is left to read it. It keeps such requests apart in the log.
  CANCELLED: 499,
} as const satisfies Partial<Record<AppErrorCode, number>>;
type ApplicationErrorCode = keyof typeof APPLICATION_STATUS;

/**
 * 404 and 410: this ID leads nowhere, now or any more. 502: the source or its provider is to blame. 503: try
 * again later. No failure of a source is a 401, 403 or 429, which would be about the client's own credentials
 * and requests.
 */
const RESOLUTION_STATUS: Readonly<Record<ResolutionErrorCode, number>> = {
  INVALID_REFERENCE: 404,
  NOT_FOUND: 404,
  EXPIRED_REFERENCE: 410,
  UNKNOWN_PROVIDER: 410,
  VERSION_MISMATCH: 410,
  CANCELLED: 499,
  ACCESS_DENIED: 502,
  CHALLENGE_REQUIRED: 502,
  EXPIRED_ARTIFACT: 502,
  IDENTITY_MISMATCH: 502,
  INTERNAL: 502,
  INVALID_ARTIFACT: 502,
  INVALID_CURSOR: 502,
  INVALID_OUTPUT: 502,
  INVALID_QUERY: 502,
  PARSE_FAILED: 502,
  UNSUPPORTED_ARTIFACT: 502,
  UNSUPPORTED_CAPABILITY: 502,
  PROVIDER_DISABLED: 503,
  PROVIDER_STOPPED: 503,
  RATE_LIMITED: 503,
  UNAVAILABLE: 503,
  TIMEOUT: 504,
};
export const RESOLUTION_ERROR_CODES = Object.keys(RESOLUTION_STATUS) as ResolutionErrorCode[];

type PublicErrorCode =
  (typeof REQUEST_ERROR_CODES)[number] | ApplicationErrorCode | ResolutionErrorCode;
/** Those of administration never occur in the public API, and have a list of their own. */
export type ApiErrorCode = PublicErrorCode | AdminErrorCode;

export const API_ERROR_CODES: readonly PublicErrorCode[] = [
  ...new Set<PublicErrorCode>([
    ...REQUEST_ERROR_CODES,
    ...(Object.keys(APPLICATION_STATUS) as ApplicationErrorCode[]),
    ...RESOLUTION_ERROR_CODES,
  ]),
];

/** What went wrong, independent of the format in which it is reported. */
export interface Problem {
  readonly status: number;
  readonly code: ApiErrorCode;
  /** Written by this application. Never repeats what a client or a provider has sent. */
  readonly message: string;
  /** Which fields are wrong, and by which rule. */
  readonly details?: readonly string[];
  /** Whose failure it is, if not that of the service. */
  readonly provider?: ProviderIdentity;
  readonly retryAfterMs?: number;
}

export interface ApiErrorBody {
  readonly error: Omit<Problem, 'status'> & { readonly requestId: string };
}

/** Whether the search service, or anything else of the application, refused the request. */
export function problemOf(error: unknown): Problem | undefined {
  if (!(error instanceof AppError) || !(error.code in APPLICATION_STATUS)) return undefined;
  const code = error.code as ApplicationErrorCode;
  // `AppError` appends its issues, which have a place of their own here.
  const [message = ''] = error.message.split(':');
  return {
    status: APPLICATION_STATUS[code],
    code,
    message,
    ...(error.issues.length === 0 ? {} : { details: error.issues }),
    ...(APPLICATION_STATUS[code] === 503 ? { retryAfterMs: 1000 } : {}),
  };
}

export function resolutionProblem(error: ResolutionFailure, provider?: ProviderIdentity): Problem {
  const { code, message, retry } = error;
  return {
    status: RESOLUTION_STATUS[code],
    code,
    message,
    ...(provider === undefined ? {} : { provider }),
    ...(retry === undefined ? {} : { retryAfterMs: retry.retryAfterMs }),
  };
}

interface ValidationIssue {
  readonly keyword: string;
  readonly instancePath: string;
}

/** Problems that Fastify finds before a handler runs: malformed, too large or not what the schema says. */
export function requestProblem(
  error: Error & {
    readonly statusCode?: number;
    readonly validation?: readonly ValidationIssue[];
    readonly validationContext?: string;
  },
): Problem | undefined {
  const { statusCode: status = 500, validation, validationContext } = error;
  if (status < 400 || status >= 500) return undefined;
  if (validation !== undefined) {
    const place = validationContext ?? 'request';
    return {
      status: 400,
      code: 'BAD_REQUEST',
      message: 'The request does not match its schema',
      // Paths and rules only. The messages of the validator could repeat a value.
      details: validation.map(({ instancePath, keyword }) => `${place}${instancePath}: ${keyword}`),
    };
  }
  const code =
    status === 413
      ? 'PAYLOAD_TOO_LARGE'
      : status === 415
        ? 'UNSUPPORTED_MEDIA_TYPE'
        : 'BAD_REQUEST';
  return { status, code, message: 'The request was rejected' };
}

export const INTERNAL_PROBLEM: Problem = Object.freeze({
  status: 500,
  code: 'INTERNAL',
  message: 'Internal error',
});

export function setRetryAfter(reply: FastifyReply, { retryAfterMs }: Problem): void {
  if (retryAfterMs !== undefined) {
    reply.header('retry-after', Math.max(1, Math.ceil(retryAfterMs / 1000)));
  }
}

/** The error envelope of every endpoint but Torznab. */
export function sendProblem(reply: FastifyReply, problem: Problem): FastifyReply {
  const { status, ...described } = problem;
  setRetryAfter(reply, problem);
  const body: ApiErrorBody = { error: { ...described, requestId: reply.request.id } };
  return reply.code(status).type('application/json; charset=utf-8').send(body);
}
