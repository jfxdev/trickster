import { displayText, type Category } from '@trickstarr/sdk';

/**
 * What the user would rather have. Affects the order only: nothing is left out because of it, and
 * providers are not told.
 */
export interface RankingPreferences {
  /** Games only. */
  readonly platform?: string;
  /** Movies and games. */
  readonly edition?: string;
  /** Movies and series. */
  readonly quality?: string;
}

const PREFERENCES = ['platform', 'edition', 'quality'] as const;
type Preference = (typeof PREFERENCES)[number];

const APPLICABLE: Readonly<Record<Category, readonly Preference[]>> = {
  movie: ['edition', 'quality'],
  series: ['quality'],
  game: ['platform', 'edition'],
};

const labelSchema = displayText(100);

export type PreferencesResult =
  | { readonly ok: true; readonly value: RankingPreferences }
  | { readonly ok: false; readonly issues: readonly string[] };

/** Validates preferences. Issues name fields, never their values. */
export function readPreferences(category: Category, input: unknown): PreferencesResult {
  if (input === undefined) return { ok: true, value: Object.freeze({}) };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, issues: ['preferences: must be an object'] };
  }
  const issues: string[] = [];
  const value: { [name in Preference]?: string } = {};
  const known: readonly string[] = PREFERENCES;
  if (Object.keys(input).some((name) => !known.includes(name))) {
    issues.push('preferences: unknown preference');
  }
  for (const name of PREFERENCES) {
    const label = (input as Partial<Record<Preference, unknown>>)[name];
    if (label === undefined) continue;
    const parsed = labelSchema.safeParse(label);
    if (!parsed.success) issues.push(`preferences.${name}: is not a valid label`);
    else if (!APPLICABLE[category].includes(name)) {
      issues.push(`preferences.${name}: does not apply to this category`);
    } else value[name] = parsed.data.replaceAll(/\s+/g, ' ');
  }
  return issues.length === 0 ? { ok: true, value: Object.freeze(value) } : { ok: false, issues };
}
