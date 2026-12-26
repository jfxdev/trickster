import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { isEncrypted, isRead } from '../access.js';
import { sendProblem } from '../errors.js';
import { sameSecret, type SessionStore } from './sessions.js';

const COOKIE = 'trickstarr_session';
const TOKEN = /^[\w-]{43}$/;

/** The session token of a request. Of several cookies with the name, the browser puts the closest path first. */
export function sessionToken({ headers }: FastifyRequest): string | undefined {
  for (const pair of (headers.cookie ?? '').split(';')) {
    const [name, value = ''] = pair.trim().split('=', 2);
    if (name === COOKIE) return TOKEN.test(value) ? value : undefined;
  }
  return undefined;
}

/**
 * Whether the browser may be told to send the cookie over TLS only. Without a trusted proxy, which is only possible if
 * the operator allows plain HTTP, the browser's own statement counts. It only affects its own cookie.
 */
function isSecure(request: FastifyRequest, publicUrl: string | undefined): boolean {
  if (isEncrypted(request)) return true;
  const { origin } = request.headers;
  const address = origin !== undefined && /^https?:/.test(origin) ? origin : publicUrl;
  return address?.startsWith('https:') === true;
}

/**
 * Sets the cookie, or removes it if there is no token. It has no `Path`: the browser then takes the directory
 * of the endpoint, `…/ui/api`, which stays right behind a proxy that adds a path. So it is sent to nothing else.
 */
export function setSessionCookie(
  reply: FastifyReply,
  publicUrl: string | undefined,
  token?: string,
): void {
  const attributes = [
    `${COOKIE}=${token ?? ''}`,
    'HttpOnly',
    'SameSite=Strict',
    ...(isSecure(reply.request, publicUrl) ? ['Secure'] : []),
    ...(token === undefined ? ['Max-Age=0'] : []),
  ];
  reply.header('set-cookie', attributes.join('; '));
}

/**
 * Refuses what a browser says comes from another site or was typed into the address bar. Browsers only say so
 * over TLS or on the same machine, so this is an addition to the token and does not replace it.
 */
export const requireSameOrigin: onRequestAsyncHookHandler = async (request, reply) => {
  const site = request.headers['sec-fetch-site'];
  if (site === undefined || site === 'same-origin') return;
  return sendProblem(reply, {
    status: 403,
    code: 'FORBIDDEN',
    message: 'Only the web UI may send this request',
  });
};

/** Lets only signed-in operators pass, and changes only with the token that the page has been given. */
export function requireSession(sessions: SessionStore): onRequestAsyncHookHandler {
  return async (request, reply) => {
    const session = sessions.find(sessionToken(request));
    if (session === undefined) {
      return sendProblem(reply, {
        status: 401,
        code: 'UNAUTHORIZED',
        message: 'Sign in to continue',
      });
    }
    if (isRead(request)) return;
    if (sameSecret(session.csrfToken, request.headers['x-csrf-token'])) return;
    return sendProblem(reply, {
      status: 403,
      code: 'FORBIDDEN',
      message: 'The request carries no valid CSRF token',
    });
  };
}
