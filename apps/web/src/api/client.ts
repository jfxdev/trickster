import type { ApiErrorBody, SessionStateDto } from '@trickstarr/server/contract';

type Described = Partial<Omit<ApiErrorBody['error'], 'code' | 'message'>>;

/** Whatever keeps a request from being answered. Its texts are written by the server or by this file. */
export class ApiError extends Error {
  /** 0 if there was no answer. */
  readonly status: number;
  readonly code: string;
  readonly details: readonly string[];
  readonly provider: string | undefined;
  readonly requestId: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, code: string, message: string, more: Described = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = more.details ?? [];
    this.provider = more.provider?.id;
    this.requestId = more.requestId;
    this.retryAfterMs = more.retryAfterMs;
  }
}

export interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'DELETE';
  /** Sent as JSON, or as raw bytes for a Blob. */
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly blobType?: 'application/octet-stream';
}

// Taken once: the page may show another path later, but the server stays where it is.
const ROOT = new URL('api/', document.baseURI);

// Kept in memory only. The session itself is in a cookie that scripts cannot read.
let csrfToken: string | null = null;
let onSessionEnd = (): void => undefined;

/** Called when the server no longer accepts the session. */
export function whenSessionEnds(listener: () => void): void {
  onSessionEnd = listener;
}

export function adoptSession(state: SessionStateDto): void {
  csrfToken = state.csrfToken;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  const { error } = value;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

async function failureOf(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => undefined);
  if (isErrorBody(body)) {
    const { code, message, ...rest } = body.error;
    return new ApiError(response.status, code, message, rest);
  }
  // A proxy has answered, for example.
  return new ApiError(
    response.status,
    'UNEXPECTED_RESPONSE',
    `Unexpected answer with status ${String(response.status)}`,
  );
}

function contentOf(
  body: unknown,
  blobType: string,
): { readonly type: string; readonly content: BodyInit } {
  return body instanceof Blob
    ? { type: blobType, content: body }
    : { type: 'application/json', content: JSON.stringify(body) };
}

async function send(path: string, options: RequestOptions): Promise<Response> {
  const { method = 'GET', body, signal, blobType = 'application/gzip' } = options;
  const sent = body === undefined ? undefined : contentOf(body, blobType);
  try {
    return await fetch(new URL(path, ROOT), {
      method,
      headers: {
        accept: 'application/json',
        ...(sent === undefined ? {} : { 'content-type': sent.type }),
        ...(method === 'GET' || csrfToken === null ? {} : { 'x-csrf-token': csrfToken }),
      },
      ...(sent === undefined ? {} : { body: sent.content }),
      ...(signal === undefined ? {} : { signal }),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    if (signal?.aborted === true) throw error;
    throw new ApiError(0, 'UNREACHABLE', 'The server cannot be reached');
  }
}

/** Another tab has signed in again, so this one has an outdated token. The cookie is shared. */
async function hasNewToken(): Promise<boolean> {
  const before = csrfToken;
  const response = await send('session', {});
  if (response.ok) adoptSession((await response.json()) as SessionStateDto);
  return csrfToken !== null && csrfToken !== before;
}

/** Sends a request to the operator API. Rejects with `ApiError`, or with the reason of the signal. */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  let response = await send(path, options);
  if (response.status === 403 && (await hasNewToken())) response = await send(path, options);
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
  const failure = await failureOf(response);
  if (response.status === 401) onSessionEnd();
  throw failure;
}
