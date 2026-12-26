import type { Clock } from '@trickstarr/sdk';
import type { FastifyBaseLogger, FastifyPluginCallback } from 'fastify';
import { buildApp } from './api/app.js';
import type { RecordOperation } from './application/instrumentation.js';
import type { ServiceMetrics } from './application/metrics/service-metrics.js';
import type { AdminServices } from './api/admin/services.js';
import type { ApiServices } from './api/services.js';
import type { UiServices } from './api/ui/services.js';
import type { Settings } from './infrastructure/config.js';
import { createKeyedDigest } from './infrastructure/keyed-digest.js';
import type { Secrets } from './infrastructure/secrets.js';

export interface ApiRuntimeOptions {
  readonly services: Omit<ApiServices, 'links'>;
  readonly settings: Settings;
  readonly secrets: Secrets;
  readonly clock: Clock;
  readonly logger: FastifyBaseLogger;
  readonly isReady: () => boolean;
  readonly metrics: ServiceMetrics;
  readonly record: RecordOperation;
  readonly correlate: (requestId: string, work: () => void) => void;
  readonly admin: AdminServices;
  readonly ui: UiServices | undefined;
  readonly routes?: FastifyPluginCallback;
  readonly adminRoutes?: FastifyPluginCallback;
}

/** Listening everywhere, or on a port the system chooses, says nothing about how to reach the service. */
function reachableAt({ host, port, publicUrl }: Settings['server']): string | undefined {
  if (publicUrl !== undefined) return publicUrl;
  if (port === 0 || ['', '0.0.0.0', '::', '::0'].includes(host)) return undefined;
  return `http://${host.includes(':') ? `[${host}]` : host}:${String(port)}`;
}

/** Wires the HTTP endpoints around the services. */
export function createApi(options: ApiRuntimeOptions): ReturnType<typeof buildApp> {
  const { services, settings, secrets, ui, routes, adminRoutes, ...rest } = options;
  // The key follows from the API key: links survive a restart and end when it is rotated.
  const links = createKeyedDigest(secrets.apiKey.deriveKey('torznab-link'));
  return buildApp({
    ...rest,
    apiKey: secrets.apiKey,
    password: secrets.password,
    services: { ...services, links },
    settings: settings.api,
    limits: { deadlineMs: settings.search.deadlineMs, maxResults: settings.search.maxResults },
    torznabFeed: settings.torznab.feed,
    publicUrl: reachableAt(settings.server),
    trustedProxies: settings.server.trustedProxies,
    allowInsecureHttp: settings.server.allowInsecureHttp,
    ...(ui === undefined ? {} : { ui }),
    ...(routes === undefined ? {} : { routes }),
    ...(adminRoutes === undefined ? {} : { adminRoutes }),
  });
}
