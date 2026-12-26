import type { LogFields, Logger } from '@trickstarr/sdk';
import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import type { LogLevel } from './config.js';

const SENSITIVE_KEY = /pass|secret|token|api_?key|authorization|cookie|session/i;
const MAX_TEXT = 2000;
// Scrubbed before truncating, so that a cut cannot leave part of a credential unrecognized.
const MAX_INPUT = MAX_TEXT * 8;

/** Removes URL credentials, query strings and fragments, and whole magnet links. */
export function scrub(text: string): string {
  return text
    .slice(0, MAX_INPUT)
    .replaceAll(/magnet:\?\S*/gi, 'magnet:?[REDACTED]')
    .replaceAll(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s?#]*)(?:[?#]\S*)?/gi, '$1$2')
    .slice(0, MAX_TEXT);
}

interface RequestLike {
  readonly method?: string;
  readonly url?: string;
}

export function createRootLogger(level: LogLevel, destination?: DestinationStream): PinoLogger {
  return pino(
    {
      level,
      base: null,
      serializers: {
        // Query strings can carry an API key.
        req: ({ method, url }: RequestLike) => ({ method, path: url?.split('?')[0] }),
        res: ({ statusCode }: { statusCode?: number }) => ({ statusCode }),
      },
      redact: ['req.headers', 'headers.authorization', 'headers["x-api-key"]', 'headers.cookie'],
    },
    destination,
  );
}

function scrubFields(fields: LogFields): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (SENSITIVE_KEY.test(key)) return [key, '[REDACTED]'];
      return [key, typeof value === 'string' ? scrub(value) : value];
    }),
  );
}

/** SDK logger over pino. Provider-supplied text and fields are scrubbed. */
export function createScopedLogger(root: PinoLogger, providerId?: string): Logger {
  const write =
    (level: keyof Logger) =>
    (message: string, fields: LogFields = {}): void => {
      // `providerId` is set last so that a provider cannot impersonate another.
      root[level](
        { ...scrubFields(fields), ...(providerId === undefined ? {} : { providerId }) },
        scrub(message),
      );
    };
  return Object.freeze({
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  });
}
