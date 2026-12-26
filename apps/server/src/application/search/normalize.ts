import {
  ATTRIBUTE_LIMITS,
  provenanceOf,
  type Category,
  type JsonObject,
  type JsonValue,
  type Provenance,
  type ReleaseCandidate,
  type SearchPage,
} from '@trickstarr/sdk';
import { MAX_PAGE_BYTES } from './settings.js';

/** A page of normalized releases. */
export interface SizedPage {
  readonly page: SearchPage;
  /** Size of the items as JSON. */
  readonly bytes: number;
}

const LANGUAGE_TAG = /^[a-z]{2,3}(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|\d{3}))?$/i;
const RESOLUTION = /^(\d{3,4})p$/i;
const ULTRA_HD = /^(?:4k|uhd|4k uhd|uhd 4k)$/i;
const WHOLE_NUMBER = /^\d{1,9}$/;
const IMDB_ID = /^tt\d{7,10}$/i;

function languageTag(value: JsonValue): JsonValue {
  if (typeof value !== 'string' || !LANGUAGE_TAG.test(value)) return value;
  const [language = '', ...rest] = value.split(/[-_]/);
  const subtags = rest.map((part) =>
    part.length === 4
      ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
      : part.toUpperCase(),
  );
  return [language.toLowerCase(), ...subtags].join('-');
}

function languages(value: JsonValue): JsonValue {
  return Array.isArray(value)
    ? [...new Set((value as readonly JsonValue[]).map(languageTag))]
    : value;
}

export function qualityLabel(label: string): string {
  return ULTRA_HD.test(label) ? '2160p' : label.replace(RESOLUTION, '$1p');
}

const quality = (value: JsonValue): JsonValue =>
  typeof value === 'string' ? qualityLabel(value) : value;

const wholeNumber = (value: JsonValue): JsonValue =>
  typeof value === 'string' && WHOLE_NUMBER.test(value) ? Number(value) : value;

const imdbId = (value: JsonValue): JsonValue =>
  typeof value === 'string' && IMDB_ID.test(value) ? value.toLowerCase() : value;

type Rules = Readonly<Record<string, (value: JsonValue) => JsonValue>>;

// Only another spelling of the same value. Whatever a rule does not recognize stays as it is.
const COMMON: Rules = { languages, quality, imdbId, year: wholeNumber, tmdbId: wholeNumber };
const RULES: Readonly<Record<Category, Rules>> = {
  movie: COMMON,
  series: { ...COMMON, season: wholeNumber, episode: wholeNumber },
  game: COMMON,
};

const encoder = new TextEncoder();

/** UTF-8 size of a value as JSON. */
export const jsonSize = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).byteLength;

function normalizeAttributes(category: Category, attributes: JsonObject): JsonObject {
  const rules = RULES[category];
  const normalized = Object.freeze(
    Object.fromEntries(
      Object.entries(attributes).map(([key, value]) => {
        const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
        return [key, rule === undefined ? value : rule(value)];
      }),
    ),
  );
  // `2160p` is longer than `4K`. What the SDK would refuse later is not worth the nicer spelling.
  return normalized['quality'] !== attributes['quality'] &&
    jsonSize(normalized) > ATTRIBUTE_LIMITS.maxBytes
    ? attributes
    : normalized;
}

/** Drops entries that say what a missing entry says too. A provider may send any number of them. */
function normalizeProvenance(
  provenance: Readonly<Record<string, Provenance>>,
): Readonly<Record<string, Provenance>> {
  const known: Record<string, Provenance> = {};
  for (const field of Object.keys(provenance)) {
    const origin = provenanceOf({ provenance }, field);
    if (origin !== 'unknown') known[field] = origin;
  }
  return Object.freeze(known);
}

type Described = Pick<ReleaseCandidate, 'category' | 'metadata' | 'provenance'>;

/** Gives a release or an artifact the spelling that all of them share. */
export function normalizeDescribed<T extends Described>(described: T): T {
  const { category, metadata, provenance } = described;
  return Object.freeze({
    ...described,
    metadata: Object.freeze({
      ...metadata,
      attributes: normalizeAttributes(category, metadata.attributes),
    }),
    provenance: normalizeProvenance(provenance),
  });
}

/** `undefined` for a page that exceeds its size limit. Stops at the first release too many. */
export function normalizePage(page: SearchPage, maxBytes = MAX_PAGE_BYTES): SizedPage | undefined {
  const items: ReleaseCandidate[] = [];
  let bytes = 0;
  for (const candidate of page.items) {
    const item = normalizeDescribed(candidate);
    bytes += jsonSize(item);
    if (bytes > maxBytes) return undefined;
    items.push(item);
  }
  return Object.freeze({ page: Object.freeze({ ...page, items: Object.freeze(items) }), bytes });
}
