import type { FastifyReply } from 'fastify';
import { setRetryAfter, type ApiErrorCode, type Problem } from '../errors.js';
import { document, element } from './xml.js';

/** Codes of the Newznab specification, which Torznab builds on. */
const CREDENTIALS = 100;
const MISSING_PARAMETER = 200;
const INCORRECT_PARAMETER = 201;
const NO_SUCH_FUNCTION = 202;
const FUNCTION_NOT_AVAILABLE = 203;
const NO_SUCH_ITEM = 300;
const LIMIT_REACHED = 500;
const UNKNOWN = 900;

const CODES: Readonly<Partial<Record<ApiErrorCode, number>>> = {
  UNAUTHORIZED: CREDENTIALS,
  BAD_REQUEST: INCORRECT_PARAMETER,
  INVALID_QUERY: INCORRECT_PARAMETER,
  TOO_MANY_REQUESTS: LIMIT_REACHED,
  NOT_FOUND: NO_SUCH_ITEM,
  INVALID_REFERENCE: NO_SUCH_ITEM,
  EXPIRED_REFERENCE: NO_SUCH_ITEM,
  UNKNOWN_PROVIDER: NO_SUCH_ITEM,
  VERSION_MISMATCH: NO_SUCH_ITEM,
};

/** A request that this adapter refuses itself. */
export class TorznabError extends Error {
  override readonly name = 'TorznabError';
  constructor(
    readonly status: number,
    readonly code: number,
    /** Written by this application. Does not repeat what the client has sent. */
    readonly description: string,
    readonly retryAfterMs?: number,
  ) {
    super(description);
  }
}

export const missing = (name: string) =>
  new TorznabError(400, MISSING_PARAMETER, `Missing parameter (${name})`);
export const incorrect = (name: string) =>
  new TorznabError(400, INCORRECT_PARAMETER, `Incorrect parameter (${name})`);
export const noSuchFunction = () => new TorznabError(400, NO_SUCH_FUNCTION, 'No such function');
export const notAvailable = () =>
  new TorznabError(400, FUNCTION_NOT_AVAILABLE, 'No enabled provider supports this function');
/**
 * With status 200, as Newznab has it: applications show the description to the operator only then. This is the one
 * error whose text says what to do, and it appears when an indexer is set up.
 */
export const noFeed = () =>
  new TorznabError(
    200,
    FUNCTION_NOT_AVAILABLE,
    'This server has no list of new releases until torznab.feed is set in its configuration',
  );
export const failed = (status: 503 | 504, description: string) =>
  new TorznabError(status, UNKNOWN, description, 60_000);

const write = (code: number, description: string) =>
  document(element('error', { code, description }));

export function sendTorznabError(reply: FastifyReply, error: TorznabError): FastifyReply {
  const { status, code, description, retryAfterMs } = error;
  setRetryAfter(reply, {
    status,
    code: 'BAD_REQUEST',
    message: description,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
  return reply.code(status).type('application/xml; charset=utf-8').send(write(code, description));
}

/** The error envelope of Torznab. The HTTP status is that of the REST API. */
export function sendTorznabProblem(reply: FastifyReply, problem: Problem): FastifyReply {
  const { status, code, message, details = [], retryAfterMs } = problem;
  const description = [message, ...details].join('; ');
  return sendTorznabError(
    reply,
    new TorznabError(status, CODES[code] ?? UNKNOWN, description, retryAfterMs),
  );
}
