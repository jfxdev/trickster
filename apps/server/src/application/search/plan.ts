import {
  MAX_PAGE_SIZE,
  SEARCH_FIELDS,
  searchQuerySchema,
  type ProviderManifest,
  type SearchField,
  type SearchQuery,
  type SearchQueryInput,
} from '@trickstarr/sdk';
import { AppError } from '../../domain/errors.js';
import { failure } from '../execution/failure.js';
import type { ExecutionFailure, ProviderStatus } from '../execution/provider-executor.js';
import { readPreferences, type RankingPreferences } from '../ranking/preferences.js';

const MAX_PROVIDER_FILTER = 100;

export interface SearchRequest {
  /** Without a cursor: those of providers never leave the application. */
  readonly query: SearchQueryInput;
  /** Only these providers. All that support the category when omitted. */
  readonly providers?: readonly string[];
  /** Only providers that search by these fields themselves. */
  readonly requires?: readonly SearchField[];
  /** Move matching releases up. Unlike the fields of the query, they leave nothing out. */
  readonly preferences?: RankingPreferences;
  /** `nextCursor` of the previous response. Everything else must be repeated unchanged. */
  readonly cursor?: string;
}

/** A provider taking part in a search. */
export interface Participant {
  readonly manifest: ProviderManifest;
  /** Fingerprint of its configuration. */
  readonly scope: string;
  /** What this provider is asked, for its first page. */
  readonly query: SearchQuery;
  /** Set if it was asked for by name, but cannot answer. */
  readonly refused?: ExecutionFailure;
}

export interface SearchPlan {
  readonly query: SearchQuery;
  readonly preferences: RankingPreferences;
  /** In merge order: by descending priority, then by ID. */
  readonly participants: readonly Participant[];
  /**
   * Everything a cursor depends on: the query, which providers in which version and setup, and how
   * releases are ranked.
   */
  readonly binding: string;
}

const oneSpace = (text: string) => text.replaceAll(/\s+/g, ' ');

/** One spelling for queries that ask the same thing. It is also what providers receive. */
function normalizeQuery(query: SearchQuery): SearchQuery {
  const title = oneSpace(query.title);
  const aliases = [...new Set(query.aliases.map(oneSpace))].filter((alias) => alias !== title);
  return Object.freeze({ ...query, title, aliases: Object.freeze(aliases) });
}

/** The query as text, with its fields in a fixed order. */
export function canonicalQuery(query: SearchQuery): string {
  const { category, title, aliases, year, language, pageSize, cursor } = query;
  const { season, episode } = query.category === 'series' ? query : { season: null, episode: null };
  return JSON.stringify([
    ...[category, title, aliases, year, language, season, episode, pageSize, cursor],
  ]);
}

function queryFor(query: SearchQuery, { capabilities }: ProviderManifest): SearchQuery {
  const { pagination, searchFields } = capabilities;
  const supports = (field: SearchField) => searchFields.includes(field);
  const adapted = {
    ...query,
    aliases: supports('aliases') ? query.aliases : [],
    year: supports('year') ? query.year : null,
    language: supports('language') ? query.language : null,
    // Without pagination there is no second chance to get the rest.
    pageSize:
      pagination.mode === 'none' ? MAX_PAGE_SIZE : Math.min(query.pageSize, pagination.maxPageSize),
  };
  if (adapted.category !== 'series') return Object.freeze(adapted);
  return Object.freeze({
    ...adapted,
    season: supports('season') ? adapted.season : null,
    episode: supports('episode') ? adapted.episode : null,
  });
}

function invalid(issues: readonly string[]): never {
  throw new AppError('INVALID_QUERY', 'Invalid search', issues);
}

function readQuery(input: unknown): SearchQuery {
  const parsed = searchQuerySchema.safeParse(input);
  if (!parsed.success) {
    // Paths and rules only: a query is not for the log.
    return invalid(parsed.error.issues.map(({ path, code }) => `${path.join('.')}: ${code}`));
  }
  if (parsed.data.cursor !== null) return invalid(['cursor: belongs next to the query']);
  return normalizeQuery(parsed.data);
}

function checkNames(names: readonly string[], known: ReadonlySet<string>): void {
  if (names.length === 0 || names.length > MAX_PROVIDER_FILTER) {
    invalid([`providers: must name 1 to ${String(MAX_PROVIDER_FILTER)} providers`]);
  }
  if (names.some((name) => !known.has(name))) {
    throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
  }
}

export interface PlanningContext {
  readonly registered: readonly ProviderStatus[];
  /** Higher goes first. */
  readonly priorityOf: (providerId: string) => number;
  /** Changes whenever the configuration of the provider does. */
  readonly scopeOf: (providerId: string) => string;
  /** Fingerprint of the ranker. */
  readonly ranking: string;
}

/** Validates a request and decides who takes part. */
export function planSearch(request: SearchRequest, context: PlanningContext): SearchPlan {
  const { registered, priorityOf, scopeOf, ranking } = context;
  const query = readQuery(request.query);
  const { providers: names, requires = [] } = request;
  if (requires.some((field) => !SEARCH_FIELDS.includes(field))) {
    return invalid(['requires: unknown search field']);
  }
  const preferences = readPreferences(query.category, request.preferences);
  if (!preferences.ok) return invalid(preferences.issues);
  if (names !== undefined) checkNames(names, new Set(registered.map((p) => p.manifest.id)));

  const participants = registered.flatMap(({ manifest, lifecycle }): Participant[] => {
    const { id, categories, capabilities } = manifest;
    if (names?.includes(id) === false) return [];
    const participant = { manifest, scope: scopeOf(id), query: queryFor(query, manifest) };
    const suitable =
      categories.includes(query.category) &&
      requires.every((field) => capabilities.searchFields.includes(field));
    if (suitable && lifecycle !== 'disabled') return [participant];
    // Leaving out a provider that was asked for by name would look as if it had found nothing.
    if (names === undefined) return [];
    const code = suitable ? 'PROVIDER_DISABLED' : 'UNSUPPORTED_CAPABILITY';
    return [{ ...participant, refused: failure(code) }];
  });
  participants.sort(
    ({ manifest: a }, { manifest: b }) =>
      priorityOf(b.id) - priorityOf(a.id) || (a.id < b.id ? -1 : 1),
  );
  const { platform, edition, quality } = preferences.value;
  return {
    query,
    preferences: preferences.value,
    participants,
    binding: JSON.stringify([
      canonicalQuery(query),
      [...new Set(requires)].sort(),
      participants.map(({ manifest, scope, refused }) => [
        manifest.id,
        manifest.version,
        scope,
        refused?.code ?? null,
        priorityOf(manifest.id),
      ]),
      [ranking, platform ?? null, edition ?? null, quality ?? null],
    ]),
  };
}
