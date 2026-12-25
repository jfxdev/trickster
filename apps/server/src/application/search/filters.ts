import {
  readAttributes,
  type ProviderManifest,
  type ReleaseCandidate,
  type SearchField,
  type SearchQuery,
} from '@trickster/sdk';

/** Whether two tags can mean the same language. `pt` fits both `pt-BR` and `pt-PT`. */
function sameLanguage(left: string, right: string): boolean {
  const [language, ...one] = left.toLowerCase().split('-');
  const [other, ...two] = right.toLowerCase().split('-');
  if (language !== other) return false;
  return one.length === 0 || two.length === 0 || one.join('-') === two.join('-');
}

function yearOf({ category, metadata }: ReleaseCandidate): number | undefined {
  const { year } = readAttributes(category, metadata.attributes);
  return (
    year ?? (metadata.releaseDate === null ? undefined : Number(metadata.releaseDate.slice(0, 4)))
  );
}

/**
 * Applies the search fields a provider does not support itself (ADR 002). A release is dropped only
 * if it is known not to match; one that does not say is kept.
 */
export function matches(
  release: ReleaseCandidate,
  query: SearchQuery,
  { capabilities }: ProviderManifest,
): boolean {
  const own = (field: SearchField) => !capabilities.searchFields.includes(field);
  const differs = (wanted: number | null, found: number | undefined) =>
    wanted !== null && found !== undefined && wanted !== found;

  if (own('year') && differs(query.year, yearOf(release))) return false;
  if (own('language') && query.language !== null) {
    const { language } = query;
    const { languages = [] } = readAttributes(release.category, release.metadata.attributes);
    if (languages.length > 0 && !languages.some((tag) => sameLanguage(tag, language))) return false;
  }
  if (query.category !== 'series') return true;
  const { season, episode } = readAttributes('series', release.metadata.attributes);
  if (own('season') && differs(query.season, season)) return false;
  return !(own('episode') && differs(query.episode, episode));
}
