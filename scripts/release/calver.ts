// Versions of the application: the UTC date of the release, and a number from the second one of a day on.
// The packages for npm have SemVer and do not use this. See docs/adr/030-continuous-release.md.

const VERSION = /^(\d{4})\.(\d{2})\.(\d{2})(?:\.([1-9]\d{0,5}))?$/;

export interface CalVer {
  /** `2026.12.26` */
  readonly day: string;
  /** 0 for the first release of the day, which has no suffix. */
  readonly sequence: number;
}

export function parseCalVer(text: string): CalVer | undefined {
  const [, year, month, date, sequence] = VERSION.exec(text) ?? [];
  if (year === undefined || month === undefined || date === undefined) return undefined;
  const iso = `${year}-${month}-${date}`;
  const time = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(time.getTime()) || !time.toISOString().startsWith(iso)) return undefined;
  return { day: `${year}.${month}.${date}`, sequence: Number(sequence ?? 0) };
}

/** The day comes first, then the number: `2026.12.26.10` is later than `2026.12.26.2`. */
export function compareCalVer(left: string, right: string): number {
  const [a, b] = [parseCalVer(left), parseCalVer(right)];
  if (a === undefined || b === undefined) throw new Error(`Not a release: "${left}", "${right}"`);
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return a.sequence - b.sequence;
}

/**
 * The version for a release now. `taken` holds every tag that exists, whoever made it: a number is never
 * used again, not even if its release failed. Other tags are ignored.
 */
export function nextCalVer(now: Date, taken: Iterable<string>): string {
  const day = now.toISOString().slice(0, 10).replaceAll('-', '.');
  let sequence = -1;
  for (const tag of taken) {
    const version = parseCalVer(tag);
    if (version?.day === day) sequence = Math.max(sequence, version.sequence);
  }
  return sequence < 0 ? day : `${day}.${String(sequence + 1)}`;
}
