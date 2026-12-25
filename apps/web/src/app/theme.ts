import { readonly, ref } from 'vue';
import { readPreference, writePreference } from './preferences.js';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

const isTheme = (value: unknown): value is Theme => THEMES.includes(value as Theme);

const stored = readPreference('theme');
const current = ref<Theme>(isTheme(stored) ? stored : 'system');

export const theme = readonly(current);

/** Without an attribute, the style sheet follows the system. */
export function setTheme(next: Theme): void {
  current.value = next;
  if (next === 'system') delete document.documentElement.dataset['theme'];
  else document.documentElement.dataset['theme'] = next;
  writePreference('theme', next === 'system' ? null : next);
}

export const nextTheme = (from: Theme): Theme =>
  THEMES[(THEMES.indexOf(from) + 1) % THEMES.length] ?? 'system';
