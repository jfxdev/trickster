import type { AlternativeDto, IdentityDto } from '@trickstarr/server/contract';
import { formatValue } from '../app/format.js';
import type { Label } from '../app/labels.js';

/** What a release and its alternatives have in common. */
export type SourceRelease = AlternativeDto;

export const identityLabel = ({ status }: IdentityDto): Label =>
  ({
    verified: { text: 'Verified', tone: 'ok' },
    declared: { text: 'Declared', tone: 'neutral' },
    unknown: { text: 'No hash', tone: 'neutral' },
  })[status] as Label;

export const IDENTITY_TEXT: Readonly<Record<IdentityDto['status'], string>> = {
  verified: 'Trickstarr has computed the info hash from the torrent metadata.',
  declared: 'The source states this info hash. Nobody has checked it.',
  unknown: 'The source states no info hash.',
};

/** Said wherever something could be taken for a promise about the content. */
export const CONTENT_WARNING =
  'A verified info hash says which torrent this is. It does not say that its content is safe, authentic or what the name promises.';

const SUMMARY = ['year', 'season', 'episode', 'platform', 'edition', 'quality', 'languages'];
const PREFIX: Readonly<Record<string, string>> = { season: 'S', episode: 'E' };

/** The attributes that tell similar releases apart, in one line. Providers may put any JSON there. */
export function summaryOf({ metadata }: SourceRelease): readonly string[] {
  const { attributes } = metadata;
  return SUMMARY.flatMap((key) => {
    const value = attributes[key];
    if (value === null || value === undefined || value === '' || typeof value === 'object') {
      return Array.isArray(value) && value.length > 0 ? [formatValue(value)] : [];
    }
    return [`${PREFIX[key] ?? ''}${formatValue(value)}`];
  });
}

export interface Fact {
  readonly name: string;
  readonly value: string;
  /** Nobody needs to know where nothing comes from. */
  readonly isKnown: boolean;
  readonly provenance: 'source' | 'inferred' | 'unknown';
}

const NAMES: Readonly<Record<string, string>> = {
  imdbId: 'IMDb ID',
  tmdbId: 'TMDB ID',
  artworkUrl: 'Artwork URL',
};
/** `releaseGroup` becomes `Release group`. Keys of a provider, such as `example.shelf`, stay as they are. */
export function attributeName(key: string): string {
  if (key.includes('.')) return key;
  const words = key.replaceAll(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return NAMES[key] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

/** Everything the metadata says besides name and texts, with where it comes from. Nothing is left out. */
export function factsOf(release: Pick<SourceRelease, 'metadata' | 'provenance'>): readonly Fact[] {
  const { metadata, provenance } = release;
  const origin = (field: string) => provenance[field] ?? 'unknown';
  return [
    {
      name: 'Release date',
      value: formatValue(metadata.releaseDate),
      isKnown: metadata.releaseDate !== null,
      provenance: origin('releaseDate'),
    },
    ...Object.entries(metadata.attributes).map(([key, value]) => ({
      name: attributeName(key),
      value: formatValue(value),
      isKnown: value !== null,
      provenance: origin(`attributes.${key}`),
    })),
  ];
}
