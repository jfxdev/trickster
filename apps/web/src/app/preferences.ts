/** The only things that this application stores in the browser. Neither says anything about its use. */
export type Preference = 'theme' | 'shortcuts';

const keyOf = (name: Preference): string => `trickstarr.${name}`;

export function readPreference(name: Preference): string | null {
  try {
    return localStorage.getItem(keyOf(name));
  } catch {
    return null;
  }
}

export function writePreference(name: Preference, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(keyOf(name));
    else localStorage.setItem(keyOf(name), value);
  } catch {
    // Storage is blocked or full. The choice then lasts until the page is closed.
  }
}
