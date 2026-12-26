import { SDK_VERSION, type Clock } from '@trickstarr/sdk';
import type { FastifyPluginAsync, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import type { CredentialVerifier } from '../access.js';
import { createAdminRoutes } from '../admin/routes.js';
import type { AdminServices } from '../admin/services.js';
import { createDiagnosticRoutes } from '../diagnostics/routes.js';
import { sendProblem } from '../errors.js';
import type { FailureThrottle } from '../failure-throttle.js';
import type { ApiServices } from '../services.js';
import { createV1Routes } from '../v1/routes.js';
import { UI_SCHEMAS, type LoginRequestDto, type ServiceStatusDto } from './dto.js';
import { toSessionState } from './mapping.js';
import type { UiServices } from './services.js';
import {
  requireSameOrigin,
  requireSession,
  sessionToken,
  setSessionCookie,
} from './session-access.js';
import { createSessionStore } from './sessions.js';

export interface UiApiOptions {
  readonly services: ApiServices;
  readonly ui: UiServices;
  readonly admin: AdminServices;
  readonly clock: Clock;
  readonly password: CredentialVerifier;
  /** Shared with the documentation, because it accepts the same password. */
  readonly throttle: FailureThrottle;
  /** Decides whether the connection is good enough for a password or a session. */
  readonly requireTls: onRequestAsyncHookHandler;
  readonly admit: onRequestAsyncHookHandler;
  readonly publicUrl: string | undefined;
  readonly isReady: () => boolean;
}

const NOT_FOUND = { status: 404, code: 'NOT_FOUND', message: 'No such resource' } as const;

/**
 * What the web UI calls, mounted at `/ui/api`. The operator signs in with the password and gets a session.
 * Neither the API key nor HTTP Basic works here, and the session works nowhere else.
 */
export function createUiApi(options: UiApiOptions): FastifyPluginAsync {
  const { services, ui, admin, clock, password, throttle, admit, publicUrl, isReady } = options;
  const startedAt = new Date(clock.now()).toISOString();
  const sessions = createSessionStore(clock);

  return async (api) => {
    // Internal to this image, so it is not part of the public document.
    api.addHook('onRoute', (route) => {
      route.schema = { ...route.schema, hide: true };
    });
    // Browsers send plain text to other sites without asking, but not JSON.
    api.removeContentTypeParser('text/plain');
    api.addHook('onRequest', options.requireTls);
    api.addHook('onRequest', requireSameOrigin);

    api.get(
      '/session',
      { schema: { response: { 200: UI_SCHEMAS.sessionState } } },
      (request: FastifyRequest) => toSessionState(sessions.find(sessionToken(request))),
    );

    api.post<{ Body: LoginRequestDto }>(
      '/session',
      {
        bodyLimit: 4096,
        schema: {
          body: UI_SCHEMAS.loginRequest,
          response: { 200: UI_SCHEMAS.sessionState },
        },
      },
      (request, reply) => {
        const wait = throttle.retryAfter(request.ip);
        if (wait > 0) {
          return sendProblem(reply, {
            status: 429,
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many failed attempts',
            retryAfterMs: wait * 1000,
          });
        }
        if (!password.matches(request.body.password)) {
          throttle.recordFailure(request.ip);
          return sendProblem(reply, {
            status: 401,
            code: 'UNAUTHORIZED',
            message: 'Wrong password',
          });
        }
        // A new token for every sign-in, and none is left behind.
        sessions.close(sessionToken(request));
        const { token, session } = sessions.open();
        setSessionCookie(reply, publicUrl, token);
        return reply.send(toSessionState(session));
      },
    );

    await api.register(async (operator) => {
      operator.addHook('onRequest', requireSession(sessions));
      operator.addHook('onRequest', admit);

      operator.delete('/session', async (request, reply) => {
        sessions.close(sessionToken(request));
        setSessionCookie(reply, publicUrl);
        return reply.code(204).send();
      });

      operator.get(
        '/status',
        { schema: { response: { 200: UI_SCHEMAS.serviceStatus } } },
        (): ServiceStatusDto => ({
          ready: isReady(),
          version: ui.version,
          sdkVersion: SDK_VERSION,
          startedAt,
          pluginMode:
            admin.maintenance?.mode ??
            (admin.declarative !== undefined
              ? 'declarative'
              : admin.managed === undefined
                ? 'manual'
                : 'managed'),
          safeMode: admin.maintenance?.safeMode ?? false,
        }),
      );

      // The same routes, DTOs and services as the public API, and as `/admin/v1`.
      await operator.register(createV1Routes(services), { prefix: '/v1' });
      await operator.register(createAdminRoutes(admin, { access: 'session', csrfHeader: false }));
      await operator.register(createDiagnosticRoutes(admin.diagnostics, false));

      // Everything else ends here, so that the fallback of the pages cannot answer for this scope.
      for (const path of ['/', '/*']) {
        operator.all(path, (_request, reply) => sendProblem(reply, NOT_FOUND));
      }
    });
  };
}
