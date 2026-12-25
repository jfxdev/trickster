import type { FastifyPluginCallback } from 'fastify';
import { MAX_REFERENCE_LENGTH } from '../../application/resolution/reference.js';
import { MAX_CURSOR_LENGTH } from '../../application/search/cursor.js';
import { clientSignal } from '../access.js';
import { resolutionProblem, sendProblem } from '../errors.js';
import { ref } from '../schema.js';
import type { ApiServices } from '../services.js';
import type { SearchRequestDto } from './dto.js';
import { toProviders, toResolution, toSearchRequest, toSearchResponse } from './mapping.js';

/** A cursor grows with what it covers (ADR 005). Everything else fits into the usual limit. */
const SEARCH_BODY_LIMIT = MAX_CURSOR_LENGTH + 64 * 1024;

const DESCRIPTIONS = {
  400: 'The request, its query or its cursor is not valid',
  401: 'No valid API key',
  404: 'No such ID, or the source no longer has the release',
  410: 'The ID has expired, or its provider was removed or replaced. Search again',
  413: 'The request is too large',
  415: 'Not `application/json`',
  429: 'Too many requests or failed attempts. See `Retry-After`',
  500: 'The service failed',
  502: 'The provider or its source failed, or returned an artifact that was refused',
  503: 'Too busy, stopping, or the source is not available now. See `Retry-After`',
  504: 'The source did not answer in time',
} as const;

const errors = (...statuses: (keyof typeof DESCRIPTIONS)[]) =>
  Object.fromEntries(
    statuses.map((status) => [
      status,
      { description: DESCRIPTIONS[status], ...ref('ErrorResponse') },
    ]),
  );
const security = [{ ApiKey: [] }];

/** Mounted below `/api/v1`, behind the API key. */
export function createV1Routes(services: ApiServices): FastifyPluginCallback {
  const { search, resolution, providers, sources } = services;
  return (api, _options, done) => {
    api.get(
      '/providers',
      {
        schema: {
          operationId: 'listProviders',
          tags: ['Discovery'],
          summary: 'List the providers',
          description:
            'What each provider can do and how its source has behaved. Does not contact any source.',
          security,
          response: {
            200: {
              description: 'The installed providers, also those that are disabled',
              ...ref('ProvidersResponse'),
            },
            ...errors(401, 429, 500, 503),
          },
        },
      },
      () => toProviders(providers(), sources()),
    );

    api.post<{ Body: SearchRequestDto }>(
      '/search',
      {
        bodyLimit: SEARCH_BODY_LIMIT,
        schema: {
          operationId: 'search',
          tags: ['Discovery'],
          summary: 'Search for releases',
          description:
            'Asks every suitable provider and merges what they find. **A provider that fails does not fail the ' +
            'search:** the status is 200, `partial` is true and `providers` says what happened, even if all of ' +
            'them failed.\n\nFor the next page, send the same request with `cursor` set to `nextCursor`, until ' +
            'that is null. A cursor expires after 15 minutes by default. After `INVALID_CURSOR`, ' +
            '`EXPIRED_CURSOR` or `CURSOR_MISMATCH`, start again without one.',
          security,
          body: ref('SearchRequest'),
          response: {
            200: {
              description: 'One page of results, perhaps of some providers only',
              ...ref('SearchResponse'),
            },
            ...errors(400, 401, 413, 415, 429, 500, 503),
          },
        },
      },
      async (request, reply) =>
        toSearchResponse(
          await search.search(toSearchRequest(request.body), { signal: clientSignal(reply) }),
        ),
    );

    api.post<{ Params: { id: string } }>(
      '/releases/:id/resolve',
      {
        schema: {
          operationId: 'resolveRelease',
          tags: ['Resolution'],
          summary: 'Get the magnet link or torrent metadata of a release',
          description:
            'Asks the provider that found the release, and no other. Needs no body. The result is never cached ' +
            'and never contains the content itself. **A verified info hash proves which torrent this is, not ' +
            'that its content is safe or authentic.**',
          security,
          params: {
            type: 'object',
            required: ['id'],
            properties: {
              id: {
                type: 'string',
                minLength: 1,
                maxLength: MAX_REFERENCE_LENGTH,
                description: '`id` of a release or of an alternative. Not its `guid`.',
              },
            },
          },
          response: {
            200: { description: 'The artifact, checked by this service', ...ref('Resolution') },
            ...errors(400, 401, 404, 410, 429, 500, 502, 503, 504),
          },
        },
      },
      async (request, reply) => {
        const outcome = await resolution.resolve(request.params.id, {
          signal: clientSignal(reply),
        });
        if (outcome.ok) return toResolution(outcome.value);
        return sendProblem(reply, resolutionProblem(outcome.error, outcome.provider));
      },
    );
    done();
  };
}
