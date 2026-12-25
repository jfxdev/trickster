import { randomUUID } from 'node:crypto';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyPluginCallback,
} from 'fastify';
import { sendError, type ApiErrorCode } from './errors.js';
import type { FailureThrottle } from './failure-throttle.js';

export interface ApiKeyVerifier {
  matches(candidate: string): boolean;
}

export interface AppOptions {
  readonly logger: FastifyBaseLogger;
  readonly apiKey: ApiKeyVerifier;
  readonly throttle: FailureThrottle;
  readonly isReady: () => boolean;
  /** Protected routes, mounted under `/api`. */
  readonly routes?: FastifyPluginCallback;
}

const CLIENT_ERRORS: Readonly<Record<number, ApiErrorCode>> = {
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

export function buildApp(options: AppOptions) {
  const { apiKey, throttle, isReady, routes } = options;
  const app = Fastify({
    loggerInstance: options.logger,
    // Fastify's request logging includes query strings; a safe line is logged below instead.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    bodyLimit: 64 * 1024,
    requestTimeout: 30_000,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    frameworkErrors: (_error, request, reply) => {
      void sendError(reply, 400, 'BAD_REQUEST', `Malformed request (${request.method})`);
    },
  });

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
  });
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      const code = CLIENT_ERRORS[status] ?? 'BAD_REQUEST';
      return sendError(reply, status, code, 'The request was rejected');
    }
    request.log.error({ errorName: error.name }, 'request failed');
    return sendError(reply, 500, 'INTERNAL', 'Internal error');
  });
  app.setNotFoundHandler((_request, reply) =>
    sendError(reply, 404, 'NOT_FOUND', 'No such resource'),
  );

  app.get('/healthz', () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply) => {
    if (isReady()) return { status: 'ready' };
    return reply.code(503).send({ status: 'not_ready' });
  });

  // Authentication is bound to this scope, so it cannot be bypassed by how a path is spelled.
  void app.register(
    async (api) => {
      api.addHook('onRequest', async (request, reply) => {
        const wait = throttle.retryAfter(request.ip);
        if (wait > 0) {
          reply.header('retry-after', wait);
          return sendError(reply, 429, 'TOO_MANY_REQUESTS', 'Too many failed attempts');
        }
        const presented = request.headers['x-api-key'];
        if (typeof presented === 'string' && apiKey.matches(presented)) return;
        if (presented !== undefined) throttle.recordFailure(request.ip);
        return sendError(reply, 401, 'UNAUTHORIZED', 'A valid API key is required');
      });
      api.setNotFoundHandler((_request, reply) =>
        sendError(reply, 404, 'NOT_FOUND', 'No such resource'),
      );
      if (routes !== undefined) await api.register(routes);
    },
    { prefix: '/api' },
  );

  return app;
}
