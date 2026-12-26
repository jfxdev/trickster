import {
  artifactSchema,
  assertActive,
  cursorSchema,
  defineProvider,
  ProviderError,
  searchPageSchema,
  type ProviderContext,
  type ScraperRequest,
  type ScraperResponse,
  type SearchQuery,
} from '@trickstarr/sdk';
import type { z } from 'zod';
import { manifest, MOCK_HOST } from './manifest.js';
import { parseBody, toArtifact, toCandidate } from './parser.js';
import {
  sourceDetailSchema,
  sourceHealthSchema,
  sourceSearchSchema,
  type MockConfig,
} from './schemas.js';

const CURSOR = /^mock:page:([1-9]\d{0,3})$/;
const REFERENCE = /^mock:v1:([a-z0-9-]{1,64})$/;

async function request(
  context: ProviderContext<MockConfig>,
  target: Omit<ScraperRequest, 'host'>,
): Promise<ScraperResponse> {
  const response = await context.scraper.fetch({ host: MOCK_HOST, ...target });
  if (response.status === 404) throw new ProviderError('NOT_FOUND', 'The source has no such item');
  if (response.status !== 200) {
    throw new ProviderError('UNAVAILABLE', `The source answered ${String(response.status)}`);
  }
  return response;
}

/** Turns canonical-schema violations, such as markup in a title, into parser failures. */
function canonical<S extends z.ZodType>(schema: S, value: z.input<S>): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ProviderError('PARSE_FAILED', 'The source returned invalid metadata', {
    cause: parsed.error,
  });
}

function pageOf(query: SearchQuery): number {
  if (query.cursor === null) return 1;
  const match = CURSOR.exec(query.cursor);
  if (match === null) throw new ProviderError('INVALID_CURSOR', 'Unknown cursor');
  return Number(match[1]);
}

function sourceQuery(query: SearchQuery, page: number, size: number): Record<string, string> {
  const optional = {
    year: query.year,
    season: query.category === 'series' ? query.season : null,
    episode: query.category === 'series' ? query.episode : null,
  };
  const present = Object.entries(optional).flatMap(([key, value]) =>
    value === null ? [] : [[key, String(value)]],
  );
  return {
    category: query.category,
    title: query.title,
    page: String(page),
    size: String(size),
    ...(Object.fromEntries(present) as Record<string, string>),
  };
}

export const mockProvider = defineProvider<MockConfig>({
  manifest,

  async search(query, context) {
    assertActive(context);
    const page = pageOf(query);
    const size = Math.min(query.pageSize, context.config.maxResults);
    const response = await request(context, {
      path: '/v1/search',
      query: sourceQuery(query, page, size),
    });
    const body = parseBody(response, sourceSearchSchema);
    context.logger.debug('search page parsed', { results: body.results.length, page });
    return canonical(searchPageSchema, {
      items: body.results.slice(0, size).map(toCandidate),
      ...(body.next === null
        ? {}
        : { nextCursor: cursorSchema.parse(`mock:page:${String(body.next)}`) }),
      ...(body.total === null ? {} : { total: body.total }),
    });
  },

  async resolve(ref, context) {
    assertActive(context);
    const id = REFERENCE.exec(ref)?.[1];
    if (id === undefined) throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
    const response = await request(context, { path: `/v1/items/${id}` });
    const item = parseBody(response, sourceDetailSchema);
    return canonical(artifactSchema, toArtifact(item, item.magnet));
  },

  async health(context) {
    assertActive(context);
    const response = await request(context, { path: '/v1/health' });
    const { status } = parseBody(response, sourceHealthSchema);
    return {
      status: status === 'ok' ? 'healthy' : 'degraded',
      checkedAt: context.clock.now(),
    };
  },
});
