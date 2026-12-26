import type { JsonValue } from '@trickstarr/sdk';

// All repetitions are bounded or start only where a run does, so that hostile text cannot make them
// slow.

/** What names a credential at the end of a parameter, header or key, as in `rss_token`. */
const SECRET_NAME =
  '(?:token|signature|passkey|pass_key|password|passwd|secret|api_?key|auth_?key|access_?key(?:_?id)?|credentials?|cookie)';
const PARAMETERS = [
  `[\\w.-]{0,40}${SECRET_NAME}_{0,2}`,
  // Names that are only suspicious as a parameter.
  'sig|sign|hmac|md5|st|policy|key-pair-id|key|expires|auth|authorization|torrent_pass|pass|pwd',
  'session_?(?:id)?|sid|jwt|ticket|hdnts|hdnea|googleaccessid|wmsauthsign',
].join('|');
const HEADERS =
  'authorization|(?:set-)?cookie|x-[\\w-]{0,30}(?:key|token|auth)|api[_-]?key|(?:access|auth|refresh|id|session)[_-]?token|pass_?key|password';

/** Patterns, each with a text that is in everything it matches. Most texts contain none of them. */
const PATTERNS: readonly (readonly [part: string, pattern: RegExp])[] = [
  // `https://user:password@host`, and the same without a scheme.
  ['//', /\/\/[^\s/?#@]{1,256}@/],
  ['=', new RegExp(`(?:^|[?&;#,\\s"'(])(?:${PARAMETERS})=[^\\s&]`, 'i')],
  [':', new RegExp(`(?:^|[\\s"'({,;])(?:${HEADERS})\\s{0,5}:\\s{0,5}\\S`, 'i')],
  // JSON inside a text.
  ['":', new RegExp(`"[\\w.-]{0,40}${SECRET_NAME}":\\s{0,5}["\\d]`, 'i')],
  ['" ', new RegExp(`"[\\w.-]{0,40}${SECRET_NAME}"\\s{1,5}:\\s{0,5}["\\d]`, 'i')],
  ['', /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{16,}/i],
  // JSON Web Token
  ['eyJ', /(?<![\w-])(?=[\w-]*eyJ)[\w-]{11,}\.[\w-]{8,}\./],
  // The address of a private tracker.
  ['/', /\/[0-9a-z]{16,64}\/announce\b|\/announce\/[0-9a-z]{16,64}/i],
  ['', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[a-z]_[0-9A-Za-z]{30}/],
  ['PRIVATE KEY', /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/],
];

/** The same names as the end of a key, without their separators. */
const SECRET_KEY =
  /(?:token|signature|passkey|password|passwd|secret|apikey|authkey|accesskey|accesskeyid|credentials?|cookie|^auth|^authorization|^pwd|^jwt|^sessionid|^sid|torrentpass)$/;
const SEPARATORS = /[-_ ]/g;
/** `a.token` is a key of provider `a`. */
const leafOf = (key: string) => key.slice(key.lastIndexOf('.') + 1);

const isSensitiveKey = (key: string): boolean =>
  SECRET_KEY.test(leafOf(key).toLowerCase().replaceAll(SEPARATORS, '')) ||
  // Anything but a plain name may be a text of its own.
  (!/^[\w.-]{1,40}$/.test(key) && isSensitiveText(key));

/** Undoes escapes that hide a separator. Twice, because a URL inside a URL is escaped twice. */
function* spellings(text: string): Iterable<string> {
  yield text;
  if (!/[%\\]/.test(text)) return;
  let plain = text;
  for (let round = 0; round < 2; round += 1) {
    const next = plain
      .replaceAll('\\/', '/')
      .replaceAll('\\"', '"')
      .replaceAll(/%([2-7][0-9a-f])/gi, (_escape, code: string) =>
        String.fromCharCode(Number.parseInt(code, 16)),
      );
    if (next === plain) return;
    plain = next;
    yield plain;
  }
}

function isSensitiveText(text: string): boolean {
  for (const spelling of spellings(text)) {
    if (PATTERNS.some(([part, pattern]) => spelling.includes(part) && pattern.test(spelling)))
      return true;
  }
  return false;
}

/**
 * Whether a value seems to hold a signed URL or a credential, and so must not be stored. This is a
 * heuristic that prefers to be wrong on the safe side: the cost of a mistake is one more request. It
 * cannot recognize every secret, so it is not what decides whether a value may leave this process.
 */
export function looksSensitive(value: JsonValue): boolean {
  if (typeof value === 'string') return isSensitiveText(value);
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return value.some((item: JsonValue) => looksSensitive(item));
  return Object.entries(value).some(
    ([key, item]) => (item !== null && isSensitiveKey(key)) || looksSensitive(item),
  );
}
