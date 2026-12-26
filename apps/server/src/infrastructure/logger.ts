import type { LogFields, Logger } from '@trickstarr/sdk';
import { pino, stdTimeFunctions, type DestinationStream, type Logger as PinoLogger } from 'pino';
import type { LogLevel } from './config.js';

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY =
  /pass|secret|token|api[-_]?key|authorization|cookie|session|credential|signature|csrf/i;
const MAX_TEXT = 2000;
// Scrubbed before truncating, so that a cut cannot leave part of a credential unrecognized.
const MAX_INPUT = MAX_TEXT * 8;
const MAX_FRAMES = 10;
const SERIALIZED: ReadonlySet<string> = new Set(['req', 'res', 'err']);

// All of these look at a bounded number of characters from any one place, so that no text takes long.
const PATH_QUERY = /\?(?<=\/[\w\-./%~:]{0,200}\?)[^\s"'<>)]+/g;
const QUERY = /(?<=[\w\-./%~])\?[\w.~%[\]-]{1,100}=[^\s"'<>)]*/g;
const HEADER = /\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?\s{0,5}[:=]).*/gi;
const BEARER = /\b(bearer|basic)\s{1,5}[\w.~+/=-]{12,}/gi;
const ASSIGNMENT =
  /\b([\w-]{0,40}(?:pass(?:word|wd|key|phrase)|secret|token|api[-_]?key|signature|credential|csrf)[\w-]{0,40}["']?\s{0,5}[:=]\s{0,5})(?:"[^"]*"?|'[^']*'?|[^\s"'&,;]+)/gi;

/**
 * Removes URL credentials, the queries of URLs and paths, fragments, whole magnet links, and what follows the name of a
 * credential. A secret that nothing announces cannot be recognized.
 */
export function scrub(text: string): string {
  return text
    .slice(0, MAX_INPUT)
    .replaceAll(/magnet:\?\S*/gi, `magnet:?${REDACTED}`)
    .replaceAll(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s?#]*)(?:[?#]\S*)?/gi, '$1$2')
    .replaceAll(PATH_QUERY, '')
    .replaceAll(QUERY, '')
    .replaceAll(HEADER, `$1$2 ${REDACTED}`)
    .replaceAll(BEARER, `$1 ${REDACTED}`)
    .replaceAll(ASSIGNMENT, `$1${REDACTED}`)
    .slice(0, MAX_TEXT);
}

export interface DescribedError {
  readonly type: string;
  readonly code?: string;
  readonly stack: readonly string[];
}

/** What went wrong and where, without the message, which may quote anything. */
export function describeError(error: unknown): DescribedError {
  if (!(error instanceof Error)) return { type: typeof error, stack: [] };
  const { name, stack = '' } = error;
  const code: unknown = 'code' in error ? error.code : undefined;
  return {
    type: scrub(name),
    ...(typeof code === 'string' ? { code: scrub(code) } : {}),
    stack: stack
      // The message comes first, and could look like anything.
      .replace(error.message, '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, MAX_FRAMES)
      .map((line) => scrub(line.trim())),
  };
}

const hasError = (fields: unknown): boolean =>
  typeof fields === 'object' && fields !== null && 'err' in fields;

interface RequestLike {
  readonly method?: string;
  readonly url?: string;
  readonly routeOptions?: { readonly url?: string | undefined };
}

export function createRootLogger(level: LogLevel, destination?: DestinationStream): PinoLogger {
  return pino(
    {
      level,
      base: null,
      timestamp: stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        // Also for what libraries log on their own. What has a serializer is reduced by that.
        log: (fields) => {
          const plain = Object.entries(fields).filter(([key]) => !SERIALIZED.has(key));
          const serialized = Object.entries(fields).filter(([key]) => SERIALIZED.has(key));
          return { ...scrubFields(Object.fromEntries(plain)), ...Object.fromEntries(serialized) };
        },
      },
      serializers: {
        // Query strings can carry an API key, and paths the ID of a release.
        req: ({ method, url, routeOptions }: RequestLike) => ({
          method,
          path: routeOptions === undefined ? url?.split('?')[0] : (routeOptions.url ?? 'unmatched'),
        }),
        res: ({ statusCode }: { statusCode?: number }) => ({ statusCode }),
        err: describeError,
      },
      hooks: {
        // Also for what libraries log on their own.
        logMethod(args, method) {
          const [first, message] = args as unknown[];
          if (typeof first === 'string') {
            method.call(this, scrub(first));
            return;
          }
          // Without a text of its own, pino would take the message of an error.
          const text = first instanceof Error || hasError(first) ? 'error' : undefined;
          method.call(this, first, typeof message === 'string' ? scrub(message) : text);
        },
      },
    },
    destination,
  );
}

function scrubFields(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (SENSITIVE_KEY.test(key)) return [key, REDACTED];
      if (typeof value === 'string') return [key, scrub(value)];
      // Objects could hold anything. The contract of plugins allows none, but no compiler need have checked it.
      const plain = value === null || typeof value === 'number' || typeof value === 'boolean';
      return [key, plain ? value : '[OMITTED]'];
    }),
  );
}

/**
 * SDK logger over pino. Provider-supplied text and fields are scrubbed.
 * @param requestId names the request on whose behalf something is logged.
 */
export function createScopedLogger(
  root: PinoLogger,
  providerId?: string,
  requestId: () => string | undefined = () => undefined,
): Logger {
  const write =
    (level: keyof Logger) =>
    (message: string, fields: LogFields = {}): void => {
      const cause = requestId();
      // These are set last so that a provider can impersonate neither another one nor a request.
      root[level](
        {
          ...scrubFields(fields),
          ...(providerId === undefined ? {} : { providerId }),
          ...(cause === undefined ? {} : { requestId: cause }),
        },
        message,
      );
    };
  return Object.freeze({
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  });
}
