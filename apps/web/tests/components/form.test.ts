import { describe, expect, it } from 'vitest';
import {
  countFilters,
  emptyForm,
  normalizeLanguage,
  readForm,
  type SearchForm,
} from '../../src/discovery/form.js';
import { attributeName, factsOf, summaryOf } from '../../src/discovery/release.js';
import { release } from '../support/data.js';

const read = (more: Partial<SearchForm>) => readForm({ ...emptyForm(), title: 'Paper', ...more });

describe('search form', () => {
  it('sends only what was filled in', () => {
    expect(read({ title: '  Paper ' })).toEqual({
      ok: true,
      request: { query: { category: 'movie', title: 'Paper', pageSize: 25 } },
    });
  });

  it('turns every field into a request', () => {
    const form: Partial<SearchForm> = {
      category: 'series',
      aliases: ' Papel ; \nPapier',
      year: '2020',
      language: 'PT_br',
      season: '0',
      episode: '12',
      quality: '1080p',
      providers: ['b', 'a'],
      strict: true,
      pageSize: 50,
    };
    expect(read(form)).toEqual({
      ok: true,
      request: {
        query: {
          category: 'series',
          title: 'Paper',
          pageSize: 50,
          aliases: ['Papel', 'Papier'],
          year: 2020,
          language: 'pt-BR',
          season: 0,
          episode: 12,
        },
        providers: ['a', 'b'],
        requires: ['aliases', 'year', 'season', 'episode', 'language'],
        preferences: { quality: '1080p' },
      },
    });
    expect(countFilters({ ...emptyForm(), ...form })).toBe(8);
  });

  it('leaves out fields that the category does not have', () => {
    const form = { category: 'game' as const, season: '1', quality: '1080p', platform: 'Linux' };
    expect(read(form)).toMatchObject({
      request: { query: { category: 'game' }, preferences: { platform: 'Linux' } },
    });
    expect(JSON.stringify(read(form))).not.toMatch(/season|quality/);
    expect(countFilters({ ...emptyForm(), ...form })).toBe(1);
  });

  it('has nothing to be strict about without filters', () => {
    expect(JSON.stringify(read({ strict: true }))).not.toContain('requires');
  });

  it.each([
    [{ title: '  ' }, 'title'],
    [{ title: 'x'.repeat(201) }, 'title'],
    [{ year: '1869' }, 'year'],
    [{ year: '20.5' }, 'year'],
    [{ year: 'soon' }, 'year'],
    [{ category: 'series' as const, season: '-1' }, 'season'],
    [{ category: 'series' as const, episode: '10000' }, 'episode'],
    [{ language: 'portuguese language' }, 'language'],
    [{ aliases: Array.from({ length: 11 }, String).join('\n') }, 'aliases'],
  ])('says what is wrong with %j', (form, field) => {
    const result = read(form);
    expect(result.ok).toBe(false);
    expect(Object.keys(result.ok ? {} : result.issues)).toEqual([field]);
  });

  it.each([
    ['en', 'en'],
    ['PT-br', 'pt-BR'],
    ['zh-hant-tw', 'zh-Hant-TW'],
    ['es-419', 'es-419'],
    ['en-US-u-ca-buddhist', undefined],
    ['not a language', undefined],
  ])('reads the language %s as %s', (text, tag) => {
    expect(normalizeLanguage(text)).toBe(tag);
  });
});

describe('releases', () => {
  const withAttributes = (attributes: Record<string, never>) =>
    release('Paper', {
      metadata: { name: 'Paper', description: null, bio: null, releaseDate: null, attributes },
    });

  it('tolerates any type in the summary', () => {
    const attributes = {
      year: 2020,
      season: 1,
      episode: null,
      quality: { odd: true },
      languages: ['en', 'de'],
      edition: '',
      other: 'x',
    } as unknown as Record<string, never>;
    expect(summaryOf(withAttributes(attributes))).toEqual(['2020', 'S1', 'en, de']);
  });

  it('names attributes', () => {
    expect(attributeName('releaseGroup')).toBe('Release group');
    expect(attributeName('imdbId')).toBe('IMDb ID');
    expect(attributeName('archive.shelfMark')).toBe('archive.shelfMark');
  });

  it('lists every attribute with its origin', () => {
    const item = withAttributes({ year: 2020, note: null } as unknown as Record<string, never>);
    const facts = factsOf({ ...item, provenance: { 'attributes.year': 'inferred' } });
    expect(facts).toEqual([
      { name: 'Release date', value: '—', isKnown: false, provenance: 'unknown' },
      { name: 'Year', value: '2020', isKnown: true, provenance: 'inferred' },
      { name: 'Note', value: '—', isKnown: false, provenance: 'unknown' },
    ]);
  });
});
