import { containsHtml, sanitizeText } from '@trickstarr/sdk';
import { infoHashesOf, type InfoHashes } from './info-hashes.js';
import { invalid } from './problem.js';

const SCHEME = 'magnet:?';
export const MAX_MAGNET_LENGTH = 8192;
const MAX_PARAMETERS = 200;
const MAX_NAME_LENGTH = 500;
const MAX_URL_LENGTH = 2048;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TRACKER_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'udp:', 'ws:', 'wss:']);
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

export interface Magnet {
  /** Written anew from what was understood, so that no client can read something else in it. */
  readonly uri: string;
  readonly infoHashes: InfoHashes;
}

function base32ToHex(text: string): string {
  let hex = '';
  let bits = 0;
  let held = 0;
  for (const character of text.toUpperCase()) {
    held = (held << 5) | BASE32.indexOf(character);
    bits += 5;
    while (bits >= 4) {
      bits -= 4;
      hex += (held >> bits).toString(16);
      held &= (1 << bits) - 1;
    }
  }
  return hex;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return invalid('malformed percent-encoding');
  }
}

/** Values by name. `tr.1` and `tr` are the same parameter. */
function readParameters(query: string): ReadonlyMap<string, readonly string[]> {
  const parts = query.split('&').filter((part) => part !== '');
  if (parts.length > MAX_PARAMETERS) invalid('too many parameters');
  const found = new Map<string, string[]>();
  for (const part of parts) {
    const at = part.indexOf('=');
    if (at < 0) invalid('a parameter has no value');
    const name = decode(part.slice(0, at))
      .toLowerCase()
      .replace(/\.\d+$/, '');
    const values = found.get(name) ?? [];
    values.push(decode(part.slice(at + 1)));
    found.set(name, values);
  }
  return found;
}

function readTopics(topics: readonly string[]): InfoHashes {
  const v1 = new Set<string>();
  const v2 = new Set<string>();
  for (const topic of topics) {
    const [, scheme, hash = ''] = /^urn:(btih|btmh):(.*)$/is.exec(topic) ?? [];
    // Topics of other networks identify nothing here. They are left out of the new URI.
    if (scheme === undefined) continue;
    if (scheme.toLowerCase() === 'btih') {
      if (/^[0-9a-f]{40}$/i.test(hash)) v1.add(hash.toLowerCase());
      else if (/^[a-z2-7]{32}$/i.test(hash)) v1.add(base32ToHex(hash));
      else invalid('malformed "btih" topic');
    } else if (/^1220[0-9a-f]{64}$/i.test(hash)) {
      // 12 20 announces a SHA-256 hash of 32 bytes, the only kind BitTorrent uses.
      v2.add(hash.slice(4).toLowerCase());
    } else invalid('malformed "btmh" topic');
  }
  if (v1.size > 1 || v2.size > 1) invalid('names more than one torrent');
  const [first = null] = v1;
  const [second = null] = v2;
  return infoHashesOf(first, second) ?? invalid('no BitTorrent topic');
}

function isUrl(text: string, protocols: ReadonlySet<string>): boolean {
  if (text.length > MAX_URL_LENGTH || !/^[\x21-\x7E]+$/.test(text)) return false;
  return URL.canParse(text) && protocols.has(new URL(text).protocol);
}

/** How the supported optional parameters are read. `undefined` leaves a value out. */
const OPTIONAL: readonly (readonly [string, (value: string) => string | undefined, number])[] = [
  [
    'dn',
    (value) => {
      const name = sanitizeText(value);
      const usable = name !== '' && name.length <= MAX_NAME_LENGTH && !containsHtml(name);
      return usable ? name : undefined;
    },
    1,
  ],
  ['xl', (value) => (/^(?:0|[1-9]\d{0,15})$/.test(value) ? value : undefined), 1],
  ['so', (value) => (/^\d+(?:[-,]\d+)*$/.test(value) ? value : undefined), 1],
  ['tr', (value) => (isUrl(value, TRACKER_PROTOCOLS) ? value : undefined), Infinity],
  ['ws', (value) => (isUrl(value, WEB_PROTOCOLS) ? value : undefined), Infinity],
  [
    'x.pe',
    (value) =>
      /^(?:[a-z0-9.-]{1,253}|\[[0-9a-f:.]{2,45}\]):\d{1,5}$/i.test(value) ? value : undefined,
    Infinity,
  ],
];

/**
 * Checks a magnet link and writes it anew. What it names is only declared: nothing here proves that
 * such a torrent exists. Trackers, web seeds and peers are untrusted, and never contacted. Throws
 * `ArtifactProblem`.
 */
export function readMagnet(uri: string): Magnet {
  if (uri.length > MAX_MAGNET_LENGTH) invalid('is too long');
  if (!uri.startsWith(SCHEME)) invalid('is not a magnet link');
  const query = uri.slice(SCHEME.length);
  if (/[\s#]/.test(query)) invalid('has characters that must be encoded');
  const parameters = readParameters(query);
  const infoHashes = readTopics(parameters.get('xt') ?? []);

  let written =
    SCHEME +
    [
      ...(infoHashes.v1 === null ? [] : [`xt=urn:btih:${infoHashes.v1}`]),
      ...(infoHashes.v2 === null ? [] : [`xt=urn:btmh:1220${infoHashes.v2}`]),
    ].join('&');
  for (const [name, read, most] of OPTIONAL) {
    const values = (parameters.get(name) ?? []).flatMap((value) => read(value) ?? []);
    for (const value of [...new Set(values)].slice(0, most)) {
      const added = `${written}&${name}=${encodeURIComponent(value)}`;
      // Another spelling can be longer. What does not fit is optional.
      if (added.length <= MAX_MAGNET_LENGTH) written = added;
    }
  }
  return Object.freeze({ uri: written, infoHashes });
}
