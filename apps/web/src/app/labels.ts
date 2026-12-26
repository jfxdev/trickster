import type { Category, Provider } from '../api/endpoints.js';

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger';

export interface Label {
  readonly text: string;
  readonly tone: Tone;
}

export const CATEGORIES: readonly { readonly value: Category; readonly text: string }[] = [
  { value: 'movie', text: 'Movies' },
  { value: 'series', text: 'Series' },
  { value: 'game', text: 'Games' },
];

const HEALTH: Readonly<Record<Provider['health'], Label>> = {
  healthy: { text: 'Healthy', tone: 'ok' },
  degraded: { text: 'Degraded', tone: 'warn' },
  'rate-limited': { text: 'Rate limited', tone: 'warn' },
  blocked: { text: 'Blocked', tone: 'danger' },
  unavailable: { text: 'Unavailable', tone: 'danger' },
  disabled: { text: 'Disabled', tone: 'neutral' },
};

const LIFECYCLE: Readonly<Record<Exclude<Provider['lifecycle'], 'ready'>, Label>> = {
  draining: { text: 'Stopping', tone: 'warn' },
  stopped: { text: 'Stopped', tone: 'warn' },
  disabled: { text: 'Disabled', tone: 'neutral' },
};

/** Whether the service calls a provider comes first; how its source behaves matters only then. */
export const providerLabel = ({ lifecycle, health }: Provider): Label =>
  lifecycle === 'ready' ? HEALTH[health] : LIFECYCLE[lifecycle];

/** A heading for an error. The message of the server follows it, so this only sorts and never explains away. */
const ERRORS: Readonly<Record<string, string>> = {
  UNREACHABLE: 'No connection to the server',
  UNAUTHORIZED: 'Not signed in',
  FORBIDDEN: 'Request refused',
  TOO_MANY_REQUESTS: 'Too many requests',
  OVERLOADED: 'The server is busy',
  INTERNAL: 'The server failed',
  INVALID_QUERY: 'The search is not valid',
  BAD_REQUEST: 'The request is not valid',
  UNKNOWN_PROVIDER: 'A chosen provider is no longer installed',
  INVALID_CURSOR: 'These results can no longer be continued',
  EXPIRED_CURSOR: 'These results have expired',
  CURSOR_MISMATCH: 'These results can no longer be continued',
  EXPIRED_REFERENCE: 'This result has expired',
  VERSION_MISMATCH: 'The provider was replaced',
  NOT_FOUND: 'No longer there',
  RATE_LIMITED: 'The source limits requests',
  CHALLENGE_REQUIRED: 'The source asks for a check by a person',
  ACCESS_DENIED: 'The source denied access',
  IDENTITY_MISMATCH: 'The artifact is not the one that was found',
  INVALID_ARTIFACT: 'The artifact was refused',
  TIMEOUT: 'The source took too long',
  UNAVAILABLE: 'Not available now',
  TLS_REQUIRED: 'A secure connection is required',
};
export const errorTitle = (code: string): string => ERRORS[code] ?? 'Something went wrong';

const TRUNCATION: Readonly<Record<string, string>> = {
  'repeated-cursor': 'The source repeated a page, so the rest was left out',
  'depth-limit': 'The limit for pages of one source was reached',
  'result-limit': 'The limit for results was reached',
};
export const truncationText = (reason: string): string => TRUNCATION[reason] ?? 'Cut short';
