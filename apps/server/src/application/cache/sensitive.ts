import type { JsonValue } from '@trickster/sdk';

// The repetitions are bounded, so that hostile text cannot make them slow.
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/?#@]{1,256}@/i;
const SIGNED_PARAMETER =
  /(?:^|[?&;#\s])(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig|hmac|policy|key-pair-id|expires|(?:access_?|auth_?|refresh_?|id_?)?token|auth|auth_?key|api_?key|key|pass_?key|torrent_pass|pass(?:word)?|secret|session_?(?:id)?|jwt)=[^\s&]/i;
const BEARER = /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{16,}/i;
// Starts only where a run of these characters does, so that no run is read again and again.
const JSON_WEB_TOKEN = /(?<![\w-])(?=[\w-]*eyJ)[\w-]{11,}\.[\w-]{8,}\./;

const PATTERNS = [URL_CREDENTIALS, SIGNED_PARAMETER, BEARER, JSON_WEB_TOKEN];

/**
 * Whether a value seems to hold a signed URL or a credential, and so must not be stored. This is a
 * heuristic that prefers to be wrong on the safe side: the cost of a mistake is one more request.
 */
export function looksSensitive(value: JsonValue): boolean {
  if (typeof value === 'string') return PATTERNS.some((pattern) => pattern.test(value));
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some((item: JsonValue) => looksSensitive(item));
}
