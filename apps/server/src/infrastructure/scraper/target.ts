import { PolicyViolation } from './violation.js';

const MAX_TARGET_LENGTH = 8192;

/** Builds the URL of a request. The host cannot change: paths start with one slash. */
export function targetUrl(
  host: string,
  path: string,
  query: Readonly<Record<string, string>> | undefined,
): URL {
  const url = new URL(`https://${host}${path}`);
  if (query !== undefined) url.search = new URLSearchParams(query).toString();
  if (url.href.length > MAX_TARGET_LENGTH) throw new PolicyViolation('The request is too long');
  return url;
}

/** Whether a URL found in a response or a page may be followed. */
export function isAllowedUrl(url: URL, allowedHosts: readonly string[]): boolean {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    allowedHosts.includes(url.hostname)
  );
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Whether a page may send a request with this method. A render only ever reads. */
export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method);
}
