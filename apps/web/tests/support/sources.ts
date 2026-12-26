import { ProviderError, type JsonValue, type ReleaseCandidateInput } from '@trickstarr/sdk';
import type { FakeSource } from '../../../server/tests/support/api.js';

// Invented works at invented sources. Nothing here exists.
const hashOf = (digit: string) => digit.repeat(40);

interface Entry {
  readonly ref: string;
  readonly name: string;
  readonly hash?: string;
  readonly size?: number | null;
  readonly seeders?: number | null;
  readonly description?: string;
  readonly attributes?: Record<string, JsonValue>;
}

const movie = (entry: Entry): ReleaseCandidateInput => ({
  ref: entry.ref,
  category: 'movie',
  metadata: {
    name: entry.name,
    description: entry.description ?? null,
    bio: null,
    releaseDate: null,
    attributes: { ...entry.attributes },
  },
  infoHash: entry.hash ?? null,
  sizeBytes: entry.size ?? null,
  seeders: entry.seeders ?? null,
  provenance:
    entry.attributes?.['quality'] === undefined ? {} : { 'attributes.quality': 'inferred' },
});

/** Characters that mean something in HTML. The SDK already refuses complete tags. */
export const MARKUP = 'Lantern & <3 "Keeper" onerror=alert(1)';

const LIGHTHOUSE: readonly Entry[] = [
  {
    ref: 'a1',
    name: 'The Paper Lighthouse',
    hash: hashOf('a'),
    size: 1_460_000_000,
    seeders: 1204,
    description: 'A keeper folds a new lighthouse every night, because the sea keeps the old ones.',
    attributes: {
      year: 2021,
      quality: '1080p',
      languages: ['en', 'pt-BR'],
      genres: ['Drama', 'Mystery'],
      artworkUrl: 'https://artwork.example/lighthouse.png',
      'archive.shelf': { row: 3, box: 'A' },
    },
  },
  {
    ref: 'a2',
    name: 'The Paper Lighthouse: Director’s Fold',
    hash: hashOf('b'),
    size: 8_910_000_000,
    seeders: 87,
    attributes: { year: 2021, quality: '2160p', edition: 'Director’s Cut' },
  },
  { ref: 'a3', name: MARKUP, size: 734_000_000, seeders: 3, attributes: { year: 2019 } },
];

const more: readonly Entry[] = Array.from({ length: 12 }, (_, index) => ({
  ref: `m${String(index)}`,
  name: `Lighthouse Reel ${String(index + 1)}`,
  size: 50_000_000 * (index + 1),
  seeders: index,
  attributes: { year: 1950 + index },
}));

/** Has two pages, and finds nothing for `nothing`. */
export const archive: FakeSource = {
  id: 'archive',
  categories: ['movie', 'series'],
  capabilities: {
    transports: ['http'],
    pagination: { mode: 'cursor', maxPageSize: 10 },
    searchFields: ['year', 'language'],
  },
  find: ({ title, cursor, category }) => {
    if (title === 'nothing' || category !== 'movie') return { items: [] };
    return cursor === null
      ? { items: [...LIGHTHOUSE, ...more.slice(0, 7)].map(movie), nextCursor: 'second' }
      : { items: more.slice(7).map(movie) };
  },
  get: (ref) => {
    if (ref === 'a2') throw new ProviderError('NOT_FOUND', 'Gone');
    return {
      type: 'magnet',
      uri: `magnet:?xt=urn:btih:${hashOf('a')}&dn=The+Paper+Lighthouse`,
      category: 'movie',
      metadata: {
        name: 'The Paper Lighthouse',
        description: null,
        bio: null,
        releaseDate: null,
        attributes: { quality: '720p' },
      },
      infoHash: hashOf('a'),
      expiresAt: null,
    };
  },
};

export const commons: FakeSource = {
  id: 'commons',
  categories: ['movie', 'game'],
  find: ({ title }) => ({
    items:
      title === 'nothing'
        ? []
        : [
            movie({
              ref: 'c1',
              name: 'Paper Lighthouse (Restored)',
              size: 2_200_000_000,
              attributes: { year: 2021, quality: '720p', languages: ['de'] },
            }),
          ],
  }),
};

/** Always fails, and says for how long. */
export const moody: FakeSource = {
  id: 'moody',
  categories: ['movie'],
  find: () => {
    throw new ProviderError('RATE_LIMITED', 'Slow down', { retry: { retryAfterMs: 90_000 } });
  },
};

export const dormant: FakeSource = { id: 'dormant', enabled: false, categories: ['game'] };

export const SOURCES: readonly FakeSource[] = [archive, commons, moody, dormant];
