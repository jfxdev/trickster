import { describe, expect, it } from 'vitest';
import {
  comparable,
  compareLabels,
  compareTitles,
  MAX_SIMILARITY,
} from '../../src/application/ranking/title.js';

const titles = (one: string, other: string) => compareTitles(comparable(one), comparable(other));
const labels = (one: string, other: string) => compareLabels(comparable(one), comparable(other));

describe('the same title', () => {
  it.each([
    ['case', 'The Paper Lighthouse', 'THE PAPER lighthouse'],
    ['Portuguese accents', 'O Coração de Papel', 'o coracao de papel'],
    ['composed and decomposed letters', 'Avó', 'Avo\u0301'],
    ['punctuation', 'Paper: Harbor - Part 2', 'Paper Harbor, Part 2!'],
    ['spacing', '  Paper\t Harbor ', 'Paper\u00A0Harbor'],
    ['apostrophes', 'The Keeper’s Copo d’Água', "The Keepers Copo d'agua"],
    ['full-width apostrophes', 'Keeper＇s Harbor', "Keeper's Harbor"],
    ['ligatures and width', 'ﬁne Ｐａｐｅｒ ２', 'Fine paper 2'],
    ['special case mappings', 'Große STRASSE', 'GROSSE Straße'],
    ['the Turkish i', 'İstanbul ışık', 'istanbul isik'],
    ['the Greek sigma and accents', 'Ο Φάρος', 'ο φαροσ'],
    ['an English article at the end', 'Paper Lighthouse, The', 'The Paper Lighthouse'],
    ['a Portuguese article at the end', 'Farol de Papel, O', 'O Farol de Papel'],
    ['Cyrillic case', 'Бумажный Маяк', 'бумажный маяк'],
    ['symbols only', ' ★  ★ ', '★ ★'],
  ])('is recognized despite %s', (_name, one, other) => {
    expect(titles(one, other)).toBe(1);
    expect(titles(other, one)).toBe(1);
  });
});

describe('another title', () => {
  it.each([
    ['a translation', 'The Paper Lighthouse', 'O Farol de Papel'],
    ['a sequel', 'Paper Harbor', 'Paper Harbor 2'],
    ['the next sequel', 'Paper Harbor 2', 'Paper Harbor 3'],
    ['another numbering', 'Paper Harbor II', 'Paper Harbor 2'],
    ['a sound mark in Japanese', 'カ', 'ガ'],
    ['a vowel sign in Hindi', 'कि', 'का'],
    ['other symbols', '★', '♥'],
    ['a different end of a long title', `${'paper '.repeat(60)}x`, `${'paper '.repeat(60)}y`],
  ])('is not the same: %s', (_name, one, other) => {
    expect(titles(one, other)).toBeLessThanOrEqual(MAX_SIMILARITY);
  });

  it('does not take a translation for the same work', () => {
    expect(titles('The Paper Lighthouse', 'O Farol de Papel')).toBeLessThan(0.3);
  });

  it('is similar if it contains the words, whatever their order', () => {
    const complete = titles('paper harbor', 'Harbor, Paper: Director’s Cut 1080p');
    const partial = titles('paper harbor', 'Paper Boats');
    expect(complete).toBeGreaterThan(0.6);
    expect(partial).toBeLessThan(complete);
    expect(partial).toBeGreaterThan(0);
  });

  it('is similar despite typing errors and other word boundaries', () => {
    expect(titles('paper lighthouse', 'Papper Lighthose')).toBeGreaterThan(0.6);
    expect(titles('light house', 'Lighthouse')).toBe(MAX_SIMILARITY);
  });

  it('compares scripts without spaces', () => {
    expect(titles('紙の灯台物語', '紙の灯台')).toBeGreaterThan(0.5);
    expect(titles('紙の灯台', '時計の港')).toBe(0);
  });

  it('is unrelated if it shares only words that every title has, or a few letters', () => {
    expect(titles('The Lighthouse', 'The Harbor')).toBe(0);
    expect(titles('O Farol', 'O Porto')).toBe(0);
    expect(titles('paper', 'parse')).toBe(0);
    // Unless there is nothing else.
    expect(titles('The Of', 'Of The')).toBe(MAX_SIMILARITY);
  });
});

it('compares hostile text in bounded time', () => {
  const start = performance.now();
  for (const unit of ['a', '\u0301', 'ﷺ', ', ', "'", 'ab ', 'é', '\u{1F600}', ' ,the', 'İ']) {
    const hostile = unit.repeat(500 / unit.length);
    const prepared = comparable(hostile);
    expect(prepared.words.size).toBeLessThanOrEqual(32);
    expect(prepared.pairCount).toBeLessThan(200);
    const value = compareTitles(comparable('paper'), prepared);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(MAX_SIMILARITY);
  }
  // It takes a few milliseconds; the limit only catches growth that is out of proportion.
  expect(performance.now() - start).toBeLessThan(1000);
});

it('compares labels', () => {
  expect(labels('Director’s Cut', 'DIRECTORS CUT')).toBe(1);
  expect(labels('extended', 'Extended Edition')).toBe(0.75);
  expect(labels('PlayStation 5', 'PlayStation')).toBeNull();
  expect(labels('PlayStation 5', 'PlayStation 4')).toBe(0);
  expect(labels('PC', 'Console')).toBe(0);
  expect(labels('★', '♥')).toBe(0);
});
