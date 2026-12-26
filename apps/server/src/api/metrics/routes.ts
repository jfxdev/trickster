import type { FastifyPluginCallback, onRequestAsyncHookHandler } from 'fastify';
import type { ServiceMetrics } from '../../application/metrics/service-metrics.js';
import { ref } from '../schema.js';
import { EXPOSITION_TYPE, writeExposition } from './exposition.js';

export interface MetricsRouteOptions {
  readonly metrics: ServiceMetrics;
  readonly authenticate: onRequestAsyncHookHandler;
}

/**
 * Not subject to the limits of the API, because it must answer above all when those are reached. It asks no
 * provider and costs little.
 */
export const createMetricsRoutes =
  ({ metrics, authenticate }: MetricsRouteOptions): FastifyPluginCallback =>
  (app, _options, done) => {
    const failure = (description: string) => ({ description, ...ref('ErrorResponse') });
    app.get(
      '/metrics',
      {
        onRequest: authenticate,
        schema: {
          operationId: 'metrics',
          tags: ['Service'],
          summary: 'Counters and present state for Prometheus',
          description:
            'In the text format of Prometheus. Takes the API key as `X-API-Key` or as a bearer token. Labels ' +
            'name providers and fixed values, and never a query, a release or an address.',
          security: [{ ApiKey: [] }, { MetricsKey: [] }],
          response: {
            200: {
              description: 'All metrics',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
            401: failure('No valid API key'),
            429: failure('Too many failed attempts'),
          },
        },
      },
      (_request, reply) => reply.type(EXPOSITION_TYPE).send(writeExposition(metrics.collect())),
    );
    done();
  };
