// The interface is in English, so numbers and dates are, too.
const LOCALE = 'en';
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

const number = new Intl.NumberFormat(LOCALE);
const dateTime = new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });

export const UNKNOWN = '—';

export const formatCount = (value: number | null): string =>
  value === null ? UNKNOWN : number.format(value);

/** Decimal units with three digits, such as `1.46 GB`. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return UNKNOWN;
  let value = bytes;
  let unit = 0;
  while (value >= 999.5 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 ? value : Number(value.toPrecision(3));
  return `${String(digits)} ${UNITS[unit] ?? ''}`;
}

export const formatTime = (iso: string): string => dateTime.format(new Date(iso));

/** One unit is enough: `45 s`, `3 min`, `2 h`, `5 d`. Rounds up, because it says how long to wait. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${String(seconds)} s`;
  if (seconds < 3600) return `${String(Math.ceil(seconds / 60))} min`;
  if (seconds < 86_400) return `${String(Math.ceil(seconds / 3600))} h`;
  return `${String(Math.ceil(seconds / 86_400))} d`;
}

const isPlain = (value: unknown): value is string | number | boolean =>
  ['string', 'number', 'boolean'].includes(typeof value);

/** Metadata may be any JSON. It is only ever shown as text. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return UNKNOWN;
  if (isPlain(value)) return String(value);
  if (Array.isArray(value) && value.length > 0 && value.every(isPlain)) return value.join(', ');
  return JSON.stringify(value);
}

/** A name for a file that every system accepts. */
export function fileName(name: string, extension: string): string {
  const safe = name
    .normalize('NFKD')
    .replaceAll(/[^A-Za-z0-9._ -]+/g, '')
    .replaceAll(/\s+/g, ' ')
    .replace(/^[. ]+/, '')
    .slice(0, 120)
    .trim();
  return `${safe === '' ? 'release' : safe}.${extension}`;
}
