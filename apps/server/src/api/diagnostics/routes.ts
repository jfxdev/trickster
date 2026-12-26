import { providerIdSchema } from '@trickstarr/sdk';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import type { ProviderDiagnostics } from '../../application/provider-diagnostics.js';
import { clientSignal, CSRF_HEADER } from '../access.js';
import { sendProblem } from '../errors.js';
import { jsonSchemaOf, ref } from '../schema.js';
import type { DiagnosticRequestDto, DiagnosticResultDto, DiagnosticStatusDto } from './dto.js';
import './dto.js';

const path = '/diagnostics/:id';
const params = jsonSchemaOf(z.object({ id: providerIdSchema }));
const notFound = { status: 404, code: 'NOT_FOUND', message: 'No such provider' } as const;
const common = {
  tags: ['Administration'],
  security: [{ OperatorPassword: [] }],
  params,
};

const errors = Object.fromEntries(
  Object.entries({
    400: 'The request does not match its schema',
    401: 'The operator password is required',
    403: 'TLS or CSRF requirements were not met',
    404: 'No such provider',
    429: 'Too many requests',
    500: 'The service failed',
    503: 'The service is busy',
  }).map(([status, description]) => [status, { ...ref('AdminErrorResponse'), description }]),
);

export function createDiagnosticRoutes(
  diagnostics: ProviderDiagnostics,
  requireHeader: boolean,
): FastifyPluginCallback {
  return (app, _options, done) => {
    app.get<{ Params: { id: string }; Reply: DiagnosticStatusDto }>(
      path,
      {
        schema: {
          ...common,
          operationId: 'getProviderDiagnostics',
          summary: 'Inspect manifest validation, circuit, recent failures and metrics',
          response: {
            200: {
              ...ref('ProviderDiagnosticStatus'),
              description: 'Current diagnostics for one provider',
            },
            ...errors,
          },
        },
      },
      ({ params: { id } }, reply) => {
        const status = diagnostics.inspect(id);
        if (status !== undefined) return status;
        return void sendProblem(reply, notFound);
      },
    );
    app.post<{ Params: { id: string }; Body: DiagnosticRequestDto; Reply: DiagnosticResultDto }>(
      path,
      {
        bodyLimit: 4096,
        schema: {
          ...common,
          operationId: 'runProviderDiagnostic',
          summary: 'Probe health, test one search page, or reset a circuit',
          description:
            'Search is limited to five results from one page and returns only a count. Reset may clear ordinary failures after cooldown and preserves source restrictions.',
          ...(requireHeader
            ? {
                headers: {
                  type: 'object',
                  required: [CSRF_HEADER],
                  properties: { [CSRF_HEADER]: { type: 'string', enum: ['1'] } },
                },
              }
            : {}),
          body: ref('ProviderDiagnosticRequest'),
          response: {
            200: {
              ...ref('ProviderDiagnosticResult'),
              description:
                'An operation outcome, including typed provider failures and reset refusals',
            },
            ...errors,
            413: { ...ref('AdminErrorResponse'), description: 'The request is too large' },
            415: { ...ref('AdminErrorResponse'), description: 'Unsupported content type' },
          },
        },
      },
      async (request, reply) => {
        const {
          params: { id },
          body,
        } = request;
        const result = await diagnostics.run(id, body, clientSignal(reply));
        if (result === undefined) {
          void sendProblem(reply, notFound);
          return;
        }
        if (result.kind === 'reset') {
          request.log.info({ providerId: id, outcome: result.status }, 'circuit reset requested');
        }
        return result;
      },
    );
    done();
  };
}
