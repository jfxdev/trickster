/** Similarity looks at no more than this of a title. Equality always looks at all of it. */
const MAX_WORDS = 32;
const MAX_LETTERS = 200;

/** The most two different titles can reach. */
export const MAX_SIMILARITY = 0.8;
/** Below this, two titles share letters only by chance. */
const MIN_LETTER_SIMILARITY = 0.5;

const APOSTROPHES = /['’‘ʼ`´]/g;
// Elsewhere a mark can make another letter, as in Japanese, or be a vowel, as in Hindi.
const ACCENTS = /([\p{Script=Latin}\p{Script=Greek}])\p{Mn}+/gu;
const WORD = /[\p{L}\p{M}\p{N}]+/gu;

/** English and Portuguese articles, which catalogues put last: "Lighthouse, The". */
const ARTICLES = new Set(['the', 'a', 'an', 'o', 'os', 'as', 'um', 'uma']);
/** Words in most titles of these languages, which say little about whether two are similar. */
const FUNCTION_WORDS = new Set([
  ...[...ARTICLES, 'of', 'and', 'in', 'on', 'to'],
  ...['e', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na'],
]);

/** A title or label prepared for comparison. Never for display. */
export interface ComparableText {
  /** Equal for texts that differ only in case, accents, punctuation and spacing. */
  readonly key: string;
  readonly words: ReadonlySet<string>;
  /** `words` without function words, unless there are no others. */
  readonly significant: ReadonlySet<string>;
  /** How often each pair of adjacent letters occurs, ignoring spaces. */
  readonly pairs: ReadonlyMap<string, number>;
  readonly pairCount: number;
}

function fold(text: string): string {
  return (
    text
      .replaceAll(APOSTROPHES, '')
      .normalize('NFKD')
      // Again, because this makes one of the full-width form.
      .replaceAll(APOSTROPHES, '')
      // Upper case first: it is what makes `ß` and `ss`, or `ı` and `i`, the same.
      .toUpperCase()
      .toLowerCase()
      .replaceAll(ACCENTS, '$1')
      .replaceAll('ς', 'σ')
      .normalize('NFC')
  );
}

function articleFirst(folded: string): string {
  const comma = folded.lastIndexOf(',');
  const last = folded.slice(comma + 1).trim();
  return comma > 0 && ARTICLES.has(last) ? `${last} ${folded.slice(0, comma)}` : folded;
}

export function comparable(text: string): ComparableText {
  const folded = articleFirst(fold(text));
  const all = folded.match(WORD) ?? [];
  const words = all.slice(0, MAX_WORDS);
  const significant = words.filter((word) => !FUNCTION_WORDS.has(word));
  const letters = words.join('').slice(0, MAX_LETTERS);
  const pairs = new Map<string, number>();
  for (let index = 1; index < letters.length; index += 1) {
    const pair = letters.slice(index - 1, index + 1);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return {
    // A title may consist of symbols only. Then they are all there is to compare.
    key: all.length > 0 ? all.join(' ') : folded.replaceAll(/\s+/g, ' ').trim(),
    words: new Set(words),
    significant: new Set(significant.length > 0 ? significant : words),
    pairs,
    pairCount: Math.max(0, letters.length - 1),
  };
}

const shared = (one: ReadonlySet<string>, other: ReadonlySet<string>) => {
  let count = 0;
  for (const word of one) if (other.has(word)) count += 1;
  return count;
};

/** Finding what was asked for matters more than what else the name contains. */
function wordSimilarity(wanted: ComparableText, found: ComparableText): number {
  const both = shared(wanted.significant, found.significant);
  if (both === 0) return 0;
  return (0.7 * both) / wanted.significant.size + (0.3 * both) / found.significant.size;
}

/** The Dice coefficient of letter pairs. Sees through typing errors and other word boundaries. */
function letterSimilarity(one: ComparableText, other: ComparableText): number {
  if (one.pairCount === 0 || other.pairCount === 0) return 0;
  let both = 0;
  for (const [pair, count] of one.pairs) both += Math.min(count, other.pairs.get(pair) ?? 0);
  const similarity = (2 * both) / (one.pairCount + other.pairCount);
  return similarity < MIN_LETTER_SIMILARITY ? 0 : similarity;
}

/**
 * 1 for the same title, at most `MAX_SIMILARITY` for a similar one, 0 for an unrelated one. The two
 * measures are alternatives, because they mostly see the same thing.
 */
export function compareTitles(wanted: ComparableText, found: ComparableText): number {
  if (wanted.key === found.key) return 1;
  return MAX_SIMILARITY * Math.max(wordSimilarity(wanted, found), letterSimilarity(wanted, found));
}

/** 1 for the same label, `null` if `found` is less specific and may or may not be meant. */
export function compareLabels(wanted: ComparableText, found: ComparableText): number | null {
  if (wanted.key === found.key) return 1;
  const both = shared(wanted.words, found.words);
  if (both === 0) return 0;
  if (both === wanted.words.size) return 0.75;
  return both === found.words.size ? null : 0;
}
