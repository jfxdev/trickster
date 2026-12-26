import {
  readAttributes,
  type ProviderManifest,
  type ReleaseCandidate,
  type SearchField,
  type SearchQuery,
} from '@trickstarr/sdk';

/** Language, script and region of a tag. Only a script has four letters. */
function subtags(tag: string) {
  const [language, ...rest] = tag.toLowerCase().split('-');
  return {
    language,
    script: rest.find((part) => part.length === 4),
    region: rest.find((part) => part.length !== 4),
  };
}

/** Whether two tags can mean the same language. `pt` fits both `pt-BR` and `pt-PT`. */
export function sameLanguage(left: string, right: string): boolean {
  const [one, two] = [subtags(left), subtags(right)];
  const agree = (part: 'script' | 'region') =>
    one[part] === undefined || two[part] === undefined || one[part] === two[part];
  return one.language === two.language && agree('script') && agree('region');
}

/** The year a release states, directly or as part of its date. */
export function yearOf({
  category,
  metadata,
}: Pick<ReleaseCandidate, 'category' | 'metadata'>): number | undefined {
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
