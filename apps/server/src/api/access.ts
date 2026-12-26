import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import type { AdmissionControl } from '../application/admission/admission.js';
import { sendProblem, type Problem } from './errors.js';
import type { FailureThrottle } from './failure-throttle.js';

/** Compares in constant time. */
export interface CredentialVerifier {
  matches(candidate: string): boolean;
}

/** Reports a problem in the format of the endpoint. */
export type ProblemSender = (reply: FastifyReply, problem: Problem) => FastifyReply;

/** The only name for operator access. There are no users. */
export const OPERATOR = 'admin';

export interface CredentialOptions {
  /** One for each kind of credential, so that wrong passwords do not lock out the API. */
  readonly throttle: FailureThrottle;
  /**
   * Whether the request proves that it may pass. `missing` is not counted as an attempt, because browsers and
   * many clients first ask without credentials.
   */
  readonly check: (request: FastifyRequest) => 'valid' | 'wrong' | 'missing';
  readonly message: string;
  readonly send: ProblemSender;
  /** For browsers, to ask for credentials. */
  readonly challenge?: string;
}

/** Lets only requests with valid credentials pass. Runs before anything of the request is read. */
export function requireCredential(options: CredentialOptions): onRequestAsyncHookHandler {
  const { throttle, check, message, send, challenge } = options;
  return async (request, reply) => {
    const wait = throttle.retryAfter(request.ip);
    if (wait > 0) {
      return send(reply, {
        status: 429,
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many failed attempts',
        retryAfterMs: wait * 1000,
      });
    }
    const verdict = check(request);
    if (verdict === 'valid') return;
    if (verdict === 'wrong') throttle.recordFailure(request.ip);
    if (challenge !== undefined) reply.header('www-authenticate', challenge);
    return send(reply, { status: 401, code: 'UNAUTHORIZED', message });
  };
}

/**
 * Whether the client reached the service with TLS. The server itself speaks plain HTTP, so only a trusted proxy can
 * say so (`X-Forwarded-Proto`). From anybody else the header is ignored.
 */
export const isEncrypted = ({ protocol }: FastifyRequest): boolean =>
  protocol.toLowerCase() === 'https';

/**
 * Refuses operators without TLS, before a password is asked for, read or compared. Connections from this machine are
 * no exception, because those of a proxy that nobody has configured look the same.
 */
export function requireTls(allowInsecureHttp: boolean): onRequestAsyncHookHandler {
  return async (request, reply) => {
    if (allowInsecureHttp || isEncrypted(request)) return;
    return sendProblem(reply, {
      status: 403,
      code: 'TLS_REQUIRED',
      message:
        'Operator access needs HTTPS through a trusted proxy (TRICKSTARR_TRUSTED_PROXIES), ' +
        'or TRICKSTARR_ALLOW_INSECURE_HTTP=true for local use',
    });
  };
}

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Whether a request only reads. Everything else needs protection against requests from other sites. */
export const isRead = ({ method }: FastifyRequest): boolean => SAFE_METHODS.has(method);

export const CSRF_HEADER = 'x-trickstarr-csrf';

/**
 * Browsers repeat the password of HTTP Basic on their own, also when another site causes the request. But a page of
 * another site cannot add a header of its own without asking this server first, which never agrees.
 */
export const requireCsrfHeader: onRequestAsyncHookHandler = async (request, reply) => {
  if (isRead(request)) return;
  const { [CSRF_HEADER]: proof, 'sec-fetch-site': site } = request.headers;
  if (proof === '1' && (site === undefined || site === 'same-origin')) return;
  return sendProblem(reply, {
    status: 403,
    code: 'FORBIDDEN',
    message: 'Changes need the header X-Trickstarr-CSRF: 1, and must not come from another site',
  });
};

export function checkApiKey(apiKey: CredentialVerifier, presented: unknown) {
  if (presented === undefined) return 'missing';
  return typeof presented === 'string' && apiKey.matches(presented) ? 'valid' : 'wrong';
}

/** For Prometheus, which sends a bearer token more easily than a header of its own. */
export function checkMetricsKey(apiKey: CredentialVerifier, { headers }: FastifyRequest) {
  const { 'x-api-key': header, authorization = '' } = headers;
  // Anything but a bearer token is no attempt: browsers repeat the password of `/docs` here on their own.
  const [, token] = /^bearer +(\S+)$/i.exec(authorization) ?? [];
  return checkApiKey(apiKey, header ?? token);
}

/** HTTP Basic (RFC 7617) with the fixed name `admin`. */
export function checkPassword(password: CredentialVerifier, authorization: string | undefined) {
  if (authorization === undefined) return 'missing';
  const [, encoded] = /^basic +([A-Za-z0-9+/]+={0,2})$/i.exec(authorization) ?? [];
  if (encoded === undefined) return 'wrong';
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const end = text.indexOf(':');
  // The name is no secret, but the password is always compared, so that nothing shows which one was wrong.
  const matches = password.matches(text.slice(end + 1));
  return matches && end >= 0 && text.slice(0, end) === OPERATOR ? 'valid' : 'wrong';
}

/** Runs once the connection is done with this response, whether it was sent or not. */
function onClose({ raw }: FastifyReply, work: () => void): void {
  // The client may have gone while an earlier hook was running.
  if (raw.destroyed) work();
  else raw.once('close', work);
}

/** Takes a place among the requests in progress, and gives it back when the connection is done with it. */
export function admitRequests(
  admission: AdmissionControl,
  send: ProblemSender,
  onRefused: (reason: 'rate' | 'overload') => void,
): onRequestAsyncHookHandler {
  return async (_request, reply) => {
    const place = admission.admit();
    if (place.admitted) {
      onClose(reply, () => {
        place.release();
      });
      return;
    }
    const { reason, retryAfterMs } = place;
    onRefused(reason);
    return send(
      reply,
      reason === 'rate'
        ? { status: 429, code: 'TOO_MANY_REQUESTS', message: 'Too many requests', retryAfterMs }
        : { status: 503, code: 'OVERLOADED', message: 'Too many requests at once', retryAfterMs },
    );
  };
}

/**
 * Aborts when the client has gone before it got its answer. `request.signal` of Fastify is not used, because it
 * follows the stream of the request, which already closes once a body has been read.
 */
export function clientSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  onClose(reply, () => {
    if (!reply.raw.writableFinished) {
      controller.abort(new DOMException('The client has gone', 'AbortError'));
    }
  });
  return controller.signal;
}
