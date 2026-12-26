import type { SearchRequestDto } from '@trickstarr/server/contract';
import type { Category } from '../api/endpoints.js';

type Query = SearchRequestDto['query'];
type SearchField = NonNullable<SearchRequestDto['requires']>[number];

export const PAGE_SIZES = [10, 25, 50, 100] as const;

/** What the form holds: texts as they were typed. Fields of other categories are kept, but not sent. */
export interface SearchForm {
  title: string;
  category: Category;
  aliases: string;
  year: string;
  language: string;
  season: string;
  episode: string;
  quality: string;
  edition: string;
  platform: string;
  /** Empty: all that support the category. */
  providers: string[];
  /** Leave out providers that cannot search by the filters in use themselves. */
  strict: boolean;
  pageSize: number;
}

export const emptyForm = (): SearchForm => ({
  title: '',
  category: 'movie',
  aliases: '',
  year: '',
  language: '',
  season: '',
  episode: '',
  quality: '',
  edition: '',
  platform: '',
  providers: [],
  strict: false,
  pageSize: 25,
});

export type FormIssues = Partial<Record<keyof SearchForm, string>>;
export type FormResult =
  | { readonly ok: true; readonly request: SearchRequestDto }
  | { readonly ok: false; readonly issues: FormIssues };

type TextField = 'year' | 'language' | 'season' | 'episode' | 'quality' | 'edition' | 'platform';

/** Which fields a category has. Others would be refused by the server. */
const FIELDS: Readonly<Record<Category, ReadonlySet<TextField>>> = {
  movie: new Set(['year', 'language', 'quality', 'edition']),
  series: new Set(['year', 'language', 'season', 'episode', 'quality']),
  game: new Set(['year', 'language', 'edition', 'platform']),
};
export const hasField = (category: Category, field: TextField): boolean =>
  FIELDS[category].has(field);

/** The value of a field that counts for this category, or an empty text. */
const used = (form: SearchForm, field: TextField): string =>
  hasField(form.category, field) ? form[field].trim() : '';

const readAliases = (text: string): string[] =>
  text
    .split(/[\n;]/)
    .map((alias) => alias.trim())
    .filter((alias) => alias !== '');

const NUMBERS = {
  year: { min: 1870, max: 2200, text: 'A year from 1870 to 2200' },
  season: { min: 0, max: 999, text: 'A number from 0 to 999' },
  episode: { min: 0, max: 9999, text: 'A number from 0 to 9999' },
} as const;

/** The language tags that the server takes, with the usual ways to write them put right. */
export function normalizeLanguage(text: string): string | undefined {
  try {
    const [tag = ''] = Intl.getCanonicalLocales(text.replaceAll('_', '-'));
    return /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-(?:[A-Z]{2}|\d{3}))?$/.test(tag) ? tag : undefined;
  } catch {
    return undefined;
  }
}

/** Turns the form into a request, or says what is wrong. The server checks everything again. */
export function readForm(form: SearchForm): FormResult {
  const issues: FormIssues = {};
  const title = form.title.trim();
  if (title === '') issues.title = 'Enter a title';
  else if (title.length > 200) issues.title = 'At most 200 characters';

  const numberOf = (field: keyof typeof NUMBERS): number | undefined => {
    const text = used(form, field);
    if (text === '') return undefined;
    const { min, max, text: hint } = NUMBERS[field];
    const value = Number(text);
    if (/^\d+$/.test(text) && value >= min && value <= max) return value;
    issues[field] = hint;
    return undefined;
  };
  const year = numberOf('year');
  const season = numberOf('season');
  const episode = numberOf('episode');

  const languageText = used(form, 'language');
  const language = languageText === '' ? undefined : normalizeLanguage(languageText);
  if (languageText !== '' && language === undefined) issues.language = 'Such as en or pt-BR';

  const aliases = readAliases(form.aliases);
  if (aliases.length > 10) issues.aliases = 'At most 10 titles';

  if (Object.keys(issues).length > 0) return { ok: false, issues };

  const query: Query = {
    category: form.category,
    title,
    pageSize: form.pageSize,
    ...(aliases.length === 0 ? {} : { aliases }),
    ...(year === undefined ? {} : { year }),
    ...(language === undefined ? {} : { language }),
    ...(season === undefined ? {} : { season }),
    ...(episode === undefined ? {} : { episode }),
  };
  const requires = (['aliases', 'year', 'season', 'episode', 'language'] as const).filter(
    (field: SearchField) => field in query,
  );
  const preferences = Object.fromEntries(
    (['quality', 'edition', 'platform'] as const)
      .map((field) => [field, used(form, field)] as const)
      .filter(([, value]) => value !== ''),
  );
  return {
    ok: true,
    request: {
      query,
      ...(form.providers.length === 0 ? {} : { providers: [...form.providers].sort() }),
      ...(form.strict && requires.length > 0 ? { requires } : {}),
      ...(Object.keys(preferences).length === 0 ? {} : { preferences }),
    },
  };
}

/** How many filters are set that the closed panel would hide. */
export function countFilters(form: SearchForm): number {
  const texts = (
    ['year', 'language', 'season', 'episode', 'quality', 'edition', 'platform'] as const
  ).filter((field) => used(form, field) !== '').length;
  return (
    texts +
    (readAliases(form.aliases).length > 0 ? 1 : 0) +
    (form.providers.length > 0 ? 1 : 0) +
    (form.strict ? 1 : 0)
  );
}
