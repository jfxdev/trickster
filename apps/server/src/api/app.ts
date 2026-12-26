import { randomUUID } from 'node:crypto';
import type { Clock } from '@trickstarr/sdk';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyPluginCallback,
} from 'fastify';
import { createAdmissionControl } from '../application/admission/admission.js';
import { ACQUISITION_TIMEOUT_MS } from '../application/plugins/acquisition/limits.js';
import type { ApiSettings } from '../application/admission/settings.js';
import type { RecordOperation } from '../application/instrumentation.js';
import type { ServiceMetrics } from '../application/metrics/service-metrics.js';
import type { FeedSettings } from '../application/search/feed.js';
import { MAX_REFERENCE_LENGTH } from '../application/resolution/reference.js';
import {
  admitRequests,
  checkApiKey,
  checkMetricsKey,
  checkPassword,
  requireCredential,
  requireCsrfHeader,
  requireTls,
  type CredentialVerifier,
  type ProblemSender,
} from './access.js';
import { createAdminRoutes } from './admin/routes.js';
import type { AdminServices } from './admin/services.js';
import { createDiagnosticRoutes } from './diagnostics/routes.js';
import { describeRoutes, serveDocs } from './docs.js';
import { INTERNAL_PROBLEM, problemOf, requestProblem, sendProblem } from './errors.js';
import { createFailureThrottle, DEFAULT_THROTTLE } from './failure-throttle.js';
import { createMetricsRoutes } from './metrics/routes.js';
import { createSerializerFactory } from './serializers.js';
import type { ApiLimits, ApiServices } from './services.js';
import { sendTorznabProblem } from './torznab/errors.js';
import { createTorznabRoutes } from './torznab/routes.js';
import { createUiPages } from './ui/pages.js';
import { createUiApi } from './ui/routes.js';
import type { UiServices } from './ui/services.js';
import { namedSchemas } from './schema.js';
import { endOpenConnections } from './open-connections.js';
import { createV1Routes } from './v1/routes.js';
// Name the schemas that `namedSchemas` returns. Routes take only types from them.
import './admin/dto.js';
import './v1/dto.js';

export interface AppOptions {
  readonly logger: FastifyBaseLogger;
  readonly clock: Clock;
  readonly apiKey: CredentialVerifier;
  readonly password: CredentialVerifier;
  readonly services: ApiServices;
  readonly settings: ApiSettings;
  readonly limits: ApiLimits;
  /** Titles that stand in for what is new in Torznab. */
  readonly torznabFeed: FeedSettings;
  /** Where clients reach the service. Never taken from a request. */
  readonly publicUrl: string | undefined;
  /** Peers whose `X-Forwarded-For` and `X-Forwarded-Proto` are believed. */
  readonly trustedProxies: readonly string[];
  /** Lets operators in without TLS. */
  readonly allowInsecureHttp: boolean;
  readonly isReady: () => boolean;
  readonly metrics: ServiceMetrics;
  readonly record: RecordOperation;
  /** Runs `work` so that whatever is logged because of it names the request. */
  readonly correlate: (requestId: string, work: () => void) => void;
  /** Plugin administration, at `/admin/v1` and for the web UI. */
  readonly admin: AdminServices;
  /** The web UI at `/ui`. Nothing is served there without it. */
  readonly ui?: UiServices;
  /** More routes for the holder of the API key, mounted under `/api`. */
  readonly routes?: FastifyPluginCallback;
  /** Routes for the operator, mounted under `/admin`. */
  readonly adminRoutes?: FastifyPluginCallback;
}

/** To send a request, and to send one with an archive. Both end the connection. */
const BODY_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = ACQUISITION_TIMEOUT_MS + 15_000;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The body may take as long as the server allows. */
    slowBody?: boolean;
  }
}

const CHALLENGE = 'Basic realm="Trickstarr", charset="UTF-8"';
const NOT_FOUND = { status: 404, code: 'NOT_FOUND', message: 'No such resource' } as const;

const statusSchema = (...values: string[]) => ({
  type: 'object',
  required: ['status'],
  properties: { status: { type: 'string', enum: values } },
});

const probes =
  (isReady: () => boolean): FastifyPluginCallback =>
  (app, _options, done) => {
    app.get(
      '/healthz',
      {
        schema: {
          operationId: 'liveness',
          tags: ['Service'],
          summary: 'Whether the process answers',
          response: { 200: { description: 'It does', ...statusSchema('ok') } },
        },
      },
      () => ({ status: 'ok' }),
    );
    app.get(
      '/readyz',
      {
        schema: {
          operationId: 'readiness',
          tags: ['Service'],
          summary: 'Whether the service accepts work',
          description:
            'Does not depend on the sources: a source that fails is no reason to restart.',
          response: {
            200: { description: 'It does', ...statusSchema('ready') },
            503: { description: 'It is stopping', ...statusSchema('not_ready') },
          },
        },
      },
      async (_request, reply) => {
        if (isReady()) return { status: 'ready' };
        return reply.code(503).send({ status: 'not_ready' });
      },
    );
    done();
  };

export function buildApp(options: AppOptions) {
  const { clock, apiKey, password, services, limits, publicUrl, trustedProxies } = options;
  const { record, correlate } = options;
  const app = Fastify({
    loggerInstance: options.logger,
    // Fastify's request logging includes query strings; a safe line is logged below instead.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    bodyLimit: 64 * 1024,
    // For the slowest request, an upload. Others get `BODY_TIMEOUT_MS`.
    requestTimeout: UPLOAD_TIMEOUT_MS,
    http: { headersTimeout: BODY_TIMEOUT_MS },
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // Decides `request.ip`, by which failed attempts are counted.
    trustProxy: trustedProxies.length === 0 ? false : [...trustedProxies],
    routerOptions: { maxParamLength: MAX_REFERENCE_LENGTH },
    // Requests are taken as they are or refused, and never adjusted to fit.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
    schemaController: { compilersFactory: { buildSerializer: createSerializerFactory() } },
    frameworkErrors: (_error, request, reply) => {
      void sendProblem(reply, {
        status: 400,
        code: 'BAD_REQUEST',
        message: `Malformed request (${request.method})`,
      });
    },
  });
  endOpenConnections(app);
  for (const schema of namedSchemas()) app.addSchema(schema);

  app.addHook('onRequest', (request, _reply, done) => {
    correlate(request.id, done);
  });
  // Again, because reading a body goes on in the context of the connection.
  app.addHook('preValidation', (request, _reply, done) => {
    correlate(request.id, done);
  });
  app.addHook('onRequest', async (_request, reply) => {
    reply
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      // Addresses may contain an API key or a release ID.
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  });
  app.addHook('onRequest', ({ raw, routeOptions }, _reply, done) => {
    done();
    if (routeOptions.config.slowBody === true) return;
    const timer = setTimeout(() => {
      if (!raw.complete) raw.destroy();
    }, BODY_TIMEOUT_MS).unref();
    raw.once('close', () => {
      clearTimeout(timer);
    });
  });
  app.addHook('onResponse', async (request, reply) => {
    const { url: route = 'unmatched' } = request.routeOptions;
    const { statusCode, elapsedTime } = reply;
    // Of a request that matches nothing, everything is up to the client.
    const method = route === 'unmatched' ? 'any' : request.method;
    record({ type: 'http-request', method, route, statusCode, durationMs: elapsedTime });
    request.log.info(
      { method: request.method, route, statusCode, durationMs: Math.round(elapsedTime) },
      'request completed',
    );
  });

  app.setErrorHandler((error: Error, request, reply) => {
    const problem = problemOf(error) ?? requestProblem(error);
    if (problem !== undefined) return sendProblem(reply, problem);
    request.log.error({ errorName: error.name }, 'request failed');
    return sendProblem(reply, INTERNAL_PROBLEM);
  });
  app.setNotFoundHandler((_request, reply) => sendProblem(reply, NOT_FOUND));

  const admission = createAdmissionControl(clock, options.settings);
  const admit = (send: ProblemSender) =>
    admitRequests(admission, send, (reason) => {
      record({ type: 'refused-request', reason });
    });
  // Shared by REST and Torznab, because they accept the same key.
  const keyThrottle = createFailureThrottle(clock, DEFAULT_THROTTLE, () => {
    record({ type: 'wrong-credential', credential: 'api-key' });
  });
  const requireApiKey = requireCredential({
    throttle: keyThrottle,
    check: (request) => checkApiKey(apiKey, request.headers['x-api-key']),
    message: 'A valid API key is required',
    send: sendProblem,
  });
  // Shared by the documentation and the web UI, for the same reason.
  const passwordThrottle = createFailureThrottle(clock, DEFAULT_THROTTLE, () => {
    record({ type: 'wrong-credential', credential: 'password' });
  });
  const requireOperator = requireCredential({
    throttle: passwordThrottle,
    check: (request) => checkPassword(password, request.headers.authorization),
    message: 'The operator password is required',
    send: sendProblem,
    challenge: CHALLENGE,
  });

  const requireEncryption = requireTls(options.allowInsecureHttp);

  // Credentials are bound to scopes, so they cannot be bypassed by how a path is spelled.
  void app.register(async (root) => {
    await describeRoutes(root, publicUrl);
    await root.register(probes(options.isReady));
    await root.register(
      createMetricsRoutes({
        metrics: options.metrics,
        authenticate: requireCredential({
          throttle: keyThrottle,
          check: (request) => checkMetricsKey(apiKey, request),
          message: 'A valid API key is required',
          send: sendProblem,
        }),
      }),
    );

    await root.register(
      async (api) => {
        api.addHook('onRequest', requireApiKey);
        api.addHook('onRequest', admit(sendProblem));
        api.setNotFoundHandler((_request, reply) => sendProblem(reply, NOT_FOUND));
        await api.register(createV1Routes(services), { prefix: '/v1' });
        if (options.routes !== undefined) await api.register(options.routes);
      },
      { prefix: '/api' },
    );

    await root.register(
      createTorznabRoutes({
        services,
        limits,
        newest: options.torznabFeed,
        clock,
        apiKey,
        publicUrl,
        authenticate: (check, message) =>
          requireCredential({ throttle: keyThrottle, check, message, send: sendTorznabProblem }),
        admit: admit(sendTorznabProblem),
      }),
      { prefix: '/torznab' },
    );

    await root.register(async (operator) => {
      operator.addHook('onRequest', requireEncryption);
      operator.addHook('onRequest', requireOperator);
      await serveDocs(operator);
      await operator.register(
        async (admin) => {
          admin.addHook('onRequest', admit(sendProblem));
          admin.addHook('onRequest', requireCsrfHeader);
          // Also for paths that do not exist, so that nobody can find out which do.
          admin.setNotFoundHandler((_request, reply) => sendProblem(reply, NOT_FOUND));
          const routes = createAdminRoutes(options.admin, { access: 'password', csrfHeader: true });
          await admin.register(routes, { prefix: '/v1' });
          await admin.register(createDiagnosticRoutes(options.admin.diagnostics, true), {
            prefix: '/v1',
          });
          if (options.adminRoutes !== undefined) await admin.register(options.adminRoutes);
        },
        { prefix: '/admin' },
      );
    });

    const { ui } = options;
    if (ui !== undefined) {
      const uiApi = createUiApi({
        services,
        ui,
        admin: options.admin,
        clock,
        password,
        throttle: passwordThrottle,
        requireTls: requireEncryption,
        admit: admit(sendProblem),
        publicUrl,
        isReady: options.isReady,
      });
      await root.register(uiApi, { prefix: '/ui/api' });
      await root.register(createUiPages(ui.assets), { prefix: '/ui' });
      // Relative, because a proxy may have removed a path that the browser still needs.
      for (const path of ['/', '/ui']) {
        root.get(path, { schema: { hide: true } }, (_request, reply) => reply.redirect('ui/'));
      }
    }
  });

  return app;
}
