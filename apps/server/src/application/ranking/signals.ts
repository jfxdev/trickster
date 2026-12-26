import {
  languageTagSchema,
  readAttributes,
  type RecommendedAttributes,
  type Release,
} from '@trickstarr/sdk';
import { sameLanguage, yearOf } from '../search/filters.js';
import { qualityLabel } from '../search/normalize.js';
import type { RankingRequest } from './ranker.js';
import type { Signal } from './settings.js';
import { comparable, compareLabels, compareTitles, type ComparableText } from './title.js';

/** An alias is the user's word that it is the same work, but the title is what was asked for. */
const ALIAS_FACTOR = 0.95;
/** By how many years a release is off. Dates differ between countries and festivals. */
const YEAR_PROXIMITY = [1, 0.4, 0.2];

/**
 * What a release says about itself. The info hash is missing on purpose: it is a claim of the
 * source, and neither proves what the release is nor that it equals another one.
 */
interface Evidence {
  readonly title: ComparableText;
  readonly year: number | undefined;
  /** Recommended attributes that are present and well typed. */
  readonly attributes: RecommendedAttributes<'series'> & RecommendedAttributes<'game'>;
  readonly seeders: number | null;
  readonly priority: number;
  readonly release: Pick<Release, 'metadata' | 'sizeBytes'>;
}

/** From 0 to 1, or `null` if the release does not say. */
type Measure = (evidence: Evidence) => number | null;

export function evidenceOf(release: Release, { priorityOf }: RankingRequest): Evidence {
  const { category, metadata, seeders } = release;
  return {
    title: comparable(metadata.name),
    year: yearOf(release),
    attributes: readAttributes(category, metadata.attributes),
    seeders,
    priority: priorityOf(release.providerId),
    release,
  };
}

function label(
  wanted: string | undefined,
  read: (attributes: Evidence['attributes']) => string | undefined,
): Measure | undefined {
  if (wanted === undefined) return undefined;
  const prepared = comparable(wanted);
  return ({ attributes }) => {
    const found = read(attributes);
    return found === undefined ? null : compareLabels(prepared, comparable(found));
  };
}

function title({ query }: RankingRequest): Measure {
  const wanted = comparable(query.title);
  const aliases = query.aliases.map(comparable);
  // The best match counts, not their sum: a release has one title.
  return ({ title: found }) =>
    Math.max(
      compareTitles(wanted, found),
      ...aliases.map((alias) => ALIAS_FACTOR * compareTitles(alias, found)),
    );
}

function year({ query }: RankingRequest): Measure | undefined {
  const { year: wanted } = query;
  if (wanted === null) return undefined;
  return ({ year: found }) =>
    found === undefined ? null : (YEAR_PROXIMITY[Math.abs(found - wanted)] ?? 0);
}

function language({ query }: RankingRequest): Measure | undefined {
  const { language: wanted } = query;
  if (wanted === null) return undefined;
  return ({ attributes: { languages = [] } }) => {
    if (languages.includes(wanted)) return 1;
    if (languages.some((tag) => sameLanguage(tag, wanted))) return 0.8;
    // Something like "dual audio" may include it.
    const understood = languages.every((tag) => languageTagSchema.safeParse(tag).success);
    return languages.length > 0 && understood ? 0 : null;
  };
}

/** One signal, because an episode number means nothing in another season. */
function episode({ query }: RankingRequest): Measure | undefined {
  if (query.category !== 'series') return undefined;
  const { season, episode: number } = query;
  if (season === null && number === null) return undefined;
  return ({ attributes }) => {
    const pairs = [
      [season, attributes.season],
      [number, attributes.episode],
    ].filter(([wanted]) => wanted !== null);
    const known = pairs.filter(([, found]) => found !== undefined);
    if (known.some(([wanted, found]) => wanted !== found)) return 0;
    if (known.length === 0) return null;
    return known.length === pairs.length ? 1 : 0.75;
  };
}

/** Zero is a report as well. Beyond that only the order of magnitude counts. */
function availability({ seeders }: Evidence): number | null {
  if (seeders === null || seeders === 0) return seeders;
  return 0.5 + 0.1 * Math.min(5, String(seeders).length);
}

/** The share of descriptive fields a release fills in, without those another signal judges. */
function completeness(judged: ReadonlySet<Signal>, { query }: RankingRequest): Measure {
  const attributes = (
    [
      ['genres', undefined],
      ['languages', 'language'],
      ['quality', 'quality'],
      ['edition', 'edition'],
      ...(query.category === 'series' ? ([['season', 'episode']] as const) : []),
      ...(query.category === 'game' ? ([['platform', 'platform']] as const) : []),
    ] as const
  ).filter(([, signal]) => signal === undefined || !judged.has(signal));
  return (evidence) => {
    const { metadata, sizeBytes } = evidence.release;
    const known = [
      metadata.description !== null,
      metadata.bio !== null,
      sizeBytes !== null,
      ...(judged.has('year') ? [] : [evidence.year !== undefined]),
      ...attributes.map(([name]) => evidence.attributes[name] !== undefined),
    ];
    return known.filter(Boolean).length / known.length;
  };
}

/** The signals that say something about this request, in a fixed order. */
export function measuresFor(request: RankingRequest): ReadonlyMap<Signal, Measure> {
  const { platform, edition, quality } = request.preferences;
  const requested: readonly (readonly [Signal, Measure | undefined])[] = [
    ['title', title(request)],
    ['year', year(request)],
    ['language', language(request)],
    ['episode', episode(request)],
    ['platform', label(platform, (attributes) => attributes.platform)],
    ['edition', label(edition, (attributes) => attributes.edition)],
    [
      'quality',
      label(
        quality && qualityLabel(quality),
        // Normalization keeps the spelling of the source if the attributes would get too large.
        ({ quality: found }) => found && qualityLabel(found),
      ),
    ],
  ];
  const measures = new Map<Signal, Measure>();
  for (const [signal, measure] of requested) {
    if (measure !== undefined) measures.set(signal, measure);
  }
  const judged = new Set(measures.keys());
  return measures
    .set('availability', availability)
    .set('priority', ({ priority }) => (priority + 100) / 200)
    .set('completeness', completeness(judged, request));
}
