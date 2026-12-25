import {
  CATEGORIES,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  PROVENANCE,
  SEARCH_FIELDS,
  SOURCE_HEALTH,
} from '@trickster/sdk';
import { z } from 'zod';
import { EXECUTION_ERROR_CODES } from '../../application/execution/provider-executor.js';
import { SIGNALS } from '../../application/ranking/settings.js';
import { MAX_REFERENCE_LENGTH } from '../../application/resolution/reference.js';
import { MAX_CURSOR_LENGTH } from '../../application/search/cursor.js';
import { API_ERROR_CODES } from '../errors.js';
import { named, namedSchemas } from '../schema.js';

// The public contract of version 1. It is written down here and not derived from the types of the application,
// so that a change inside cannot change it, or publish a new field, without anybody noticing.

const category = z.enum(CATEGORIES);
const count = z.int().min(0);
const infoHash = z.string().describe('Lower-case hexadecimal: 40 characters for v1, 64 for v2.');
const provenance = z.enum(PROVENANCE);
const isoTime = z.iso.datetime();

const providerIdentity = named(
  'ProviderIdentity',
  z.object({ id: z.string(), version: z.string() }),
  { description: 'One version of one provider.', examples: [{ id: 'example', version: '1.0.0' }] },
);

const metadata = named(
  'Metadata',
  z.object({
    name: z.string(),
    description: z.string().nullable(),
    bio: z.string().nullable().describe('Synopsis or background as published by the source.'),
    releaseDate: z.string().nullable().describe('`YYYY-MM-DD`, or null if not known exactly.'),
    attributes: z
      .record(z.string(), z.unknown())
      .describe(
        'Any other JSON metadata. Recommended keys: imdbId, tmdbId, year, genres, languages, edition, ' +
          'quality, artworkUrl, season, episode, platform. Keys of one provider are written ' +
          '`providerId.key`. Untrusted: do not open URLs found here without thinking.',
      ),
  }),
  {
    description: 'What is known about a release. Unknown values are null or absent, never guessed.',
    examples: [
      {
        name: 'The Paper Lighthouse',
        description: null,
        bio: null,
        releaseDate: null,
        attributes: { year: 2021, languages: ['pt-BR'], 'example.shelf': 'A3' },
      },
    ],
  },
);

const provenanceMap = named('Provenance', z.record(z.string(), provenance), {
  description:
    'Where each field comes from: read from the source, or inferred by the provider. Fields that are not ' +
    'listed are of unknown origin. Attributes are written `attributes.<key>`.',
  examples: [{ name: 'source', 'attributes.year': 'inferred' }],
});

const infoHashes = z.object({ v1: infoHash.nullable(), v2: infoHash.nullable() });
const identity = named(
  'Identity',
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('verified'),
      infoHash: infoHash.describe('That of v1 if there is one, else that of v2.'),
      infoHashes,
      basis: z.literal('torrent').describe('Computed by this service from torrent metadata.'),
      verifiedAt: isoTime,
    }),
    z.object({ status: z.literal('declared'), infoHash }),
    z.object({ status: z.literal('unknown') }),
  ]),
  {
    description:
      '`verified`: this service has computed the info hash. `declared`: the source states it, and nobody has ' +
      'checked it. `unknown`: there is none. None of them says that a file is safe or authentic.',
  },
);

const guid = z
  .string()
  .describe(
    'Stable identity of this release at this source, for recognizing it again. Cannot be resolved. Of merged ' +
      'releases each keeps its own, and any of them can be the main one next time.',
  );
const sourceReleaseFields = {
  guid,
  id: z
    .string()
    .max(MAX_REFERENCE_LENGTH)
    .describe('Resolves the release. Expires, and differs in every response: do not compare it.'),
  provider: providerIdentity,
  category,
  metadata,
  infoHash: infoHash.nullable().describe('As declared by the source. See `identity`.'),
  sizeBytes: count.nullable(),
  seeders: count.nullable().describe('As claimed by the source.'),
  provenance: provenanceMap,
  identity,
  stale: z.boolean().describe('From an expired cache entry, because the source failed.'),
};

const alternative = named('Alternative', z.object(sourceReleaseFields), {
  description: 'Another release that is verified to have the same content.',
});

const release = named(
  'Release',
  z.object({
    ...sourceReleaseFields,
    relevance: z.object({
      score: z.number().min(0).max(1000).describe('Comparable within one search only.'),
      signals: z
        .partialRecord(z.enum(SIGNALS), z.number().min(0).max(1).nullable())
        .describe('How well each criterion is met. null: the release does not say.'),
    }),
    alternatives: z.array(alternative),
  }),
);

const failure = named(
  'ProviderFailure',
  z.object({
    code: z.enum(EXECUTION_ERROR_CODES),
    message: z.string(),
    retryAfterMs: count.nullable(),
  }),
  {
    examples: [
      {
        code: 'RATE_LIMITED',
        message: 'The source limits the rate of requests',
        retryAfterMs: 60_000,
      },
    ],
  },
);

const providerReport = named(
  'ProviderReport',
  z.object({
    provider: providerIdentity,
    status: z.enum(['ok', 'stale', 'failed']).describe('`ok` also means that nothing was found.'),
    error: failure.nullable(),
    releases: count,
    hasMore: z.boolean(),
    truncated: z
      .enum(['repeated-cursor', 'depth-limit', 'result-limit'])
      .nullable()
      .describe('Why the rest of this provider cannot be reached.'),
  }),
);

export const searchResponseSchema = named(
  'SearchResponse',
  z.object({
    items: z.array(release).describe('The most relevant of this page first.'),
    nextCursor: z
      .string()
      .nullable()
      .describe(
        'null at the end, and only then. A page may be short or empty and not be the last.',
      ),
    providers: z.array(providerReport),
    partial: z
      .boolean()
      .describe('Some provider failed, answered from an expired cache entry or was cut short.'),
    stale: z.boolean(),
  }),
);
export type SearchResponseDto = z.output<typeof searchResponseSchema>;
export type ReleaseDto = z.output<typeof release>;
export type AlternativeDto = z.output<typeof alternative>;
export type IdentityDto = z.output<typeof identity>;

const text = z.string().min(1).max(400);
const label = z.string().min(1).max(200);

export const searchRequestSchema = named(
  'SearchRequest',
  z.strictObject({
    query: z.strictObject({
      category,
      title: text,
      aliases: z.exactOptional(z.array(text).max(10)).describe('Other titles of the same work.'),
      year: z.exactOptional(z.int().nullable()),
      language: z.exactOptional(z.string().max(20).nullable()).describe('Such as `pt-BR`.'),
      season: z.exactOptional(z.int().min(0).nullable()).describe('Series only.'),
      episode: z.exactOptional(z.int().min(0).nullable()).describe('Series only.'),
      pageSize: z
        .exactOptional(z.int().min(1).max(MAX_PAGE_SIZE))
        .describe(`${String(DEFAULT_PAGE_SIZE)} unless set.`),
    }),
    providers: z
      .exactOptional(z.array(z.string().max(40)).min(1).max(100))
      .describe('Only these. All enabled providers of the category unless set.'),
    requires: z
      .exactOptional(z.array(z.enum(SEARCH_FIELDS)).max(SEARCH_FIELDS.length))
      .describe('Only providers that search by these fields themselves.'),
    preferences: z
      .exactOptional(
        z.strictObject({
          platform: z.exactOptional(label).describe('Games only.'),
          edition: z.exactOptional(label).describe('Movies and games.'),
          quality: z.exactOptional(label).describe('Movies and series.'),
        }),
      )
      .describe('Move matching releases up. Nothing is left out because of them.'),
    cursor: z
      .exactOptional(z.string().min(1).max(MAX_CURSOR_LENGTH))
      .describe('`nextCursor` of the previous response. Repeat everything else unchanged.'),
  }),
  {
    examples: [
      { query: { category: 'movie', title: 'The Paper Lighthouse', year: 2021, pageSize: 25 } },
      {
        query: { category: 'series', title: 'Harbour of Glass', season: 1, episode: 2 },
        preferences: { quality: '1080p' },
      },
    ],
  },
);
export type SearchRequestDto = z.output<typeof searchRequestSchema>;

const artifactFields = {
  category,
  metadata,
  infoHash: infoHash.nullable().describe('As declared by the provider.'),
  provenance: provenanceMap,
  expiresAt: isoTime.nullable(),
};

export const resolutionSchema = named(
  'Resolution',
  z.object({
    guid,
    provider: providerIdentity,
    artifact: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('magnet'), uri: z.string(), ...artifactFields }),
        z.object({
          type: z.literal('torrent'),
          contentBase64: z.string().describe('The torrent metadata, at most 5 MiB decoded.'),
          sizeBytes: count,
          ...artifactFields,
        }),
      ])
      .describe(
        'Trackers, web seeds and peers in it are untrusted, and may carry credentials of the source.',
      ),
    identity,
    infoHashes,
    searchMetadata: z
      .enum(['merged', 'unavailable'])
      .describe(
        '`merged`: `metadata` includes what the search said. `unavailable`: it is only what came with the ' +
          'artifact, for example after a restart, and a null may have been known before.',
      ),
    conflicts: z
      .array(
        z.object({
          field: z.string(),
          used: z.enum(['search', 'resolution']),
          other: z.object({ value: z.unknown(), provenance }),
        }),
      )
      .describe('Where search and resolution disagree. The artifact has the value of `used`.'),
    omitted: z.array(z.string()).describe('Attributes known from the search that did not fit.'),
  }),
);
export type ResolutionDto = z.output<typeof resolutionSchema>;

export const providersResponseSchema = named(
  'ProvidersResponse',
  z.object({
    providers: z.array(
      z.object({
        ...providerIdentity.shape,
        categories: z.array(category),
        searchFields: z.array(z.enum(SEARCH_FIELDS)),
        pagination: z.object({
          mode: z.enum(['none', 'cursor', 'page']),
          maxPageSize: count.nullable(),
        }),
        lifecycle: z
          .enum(['ready', 'draining', 'stopped', 'disabled'])
          .describe('Whether this service calls the provider.'),
        health: z
          .enum(SOURCE_HEALTH)
          .describe('How the source has behaved. Says nothing about the health of this service.'),
        retryAfterMs: count.nullable().describe('Rest of a cooldown.'),
        deprecation: z
          .object({
            since: z.string(),
            message: z.string(),
            removalDate: z.string().nullable(),
            replacementId: z.string().nullable(),
          })
          .nullable(),
      }),
    ),
  }),
  {
    examples: [
      {
        providers: [
          {
            id: 'example',
            version: '1.0.0',
            categories: ['movie'],
            searchFields: ['year'],
            pagination: { mode: 'cursor', maxPageSize: 50 },
            lifecycle: 'ready',
            health: 'healthy',
            retryAfterMs: null,
            deprecation: null,
          },
        ],
      },
    ],
  },
);
export type ProvidersResponseDto = z.output<typeof providersResponseSchema>;

export const errorResponseSchema = named(
  'ErrorResponse',
  z.object({
    error: z.object({
      code: z.enum(API_ERROR_CODES as [string, ...string[]]),
      message: z.string(),
      requestId: z.string().describe('Names the request in the log of the service.'),
      details: z
        .exactOptional(z.array(z.string()))
        .describe('Which fields are wrong, and by which rule. Values are not repeated.'),
      provider: z
        .exactOptional(providerIdentity)
        .describe('Set if this provider or its source has failed.'),
      retryAfterMs: z.exactOptional(count),
    }),
  }),
  {
    examples: [
      {
        error: {
          code: 'INVALID_QUERY',
          message: 'Invalid search',
          requestId: '00000000-0000-4000-8000-000000000000',
          details: ['year: too_small'],
        },
      },
    ],
  },
);

/** What the schemas of routes refer to. */
export const SCHEMAS = namedSchemas();
