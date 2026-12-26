import {
  readAttributes,
  type JsonValue,
  type ReleaseCandidate,
  type SearchPage,
} from '@trickstarr/sdk';

/** Free text may quote anything. A link in it could be signed or lead to a private address. */
const LINK = /:\/\/|\/\/[^\s/]+\.|magnet:/i;
/** Longer than any word or release group. Scene names are divided by dots. */
const OPAQUE_RUN = /[A-Za-z0-9+/_=-]{48}/;
/** `/t/p/w500/name.jpg`, but no escapes, parameters or long identifiers that might grant access. */
const PLAIN_PATH = /^(?:\/[\w.-]{0,40}){1,12}$/;

const isPlainText = (text: string): boolean => !LINK.test(text) && !OPAQUE_RUN.test(text);

function isPlainUrl(text: string): boolean {
  const { protocol, username, password, search, hash, pathname } = new URL(text);
  const bare = username + password + search + hash === '' && !/[?#]/.test(text);
  return protocol === 'https:' && bare && PLAIN_PATH.test(pathname);
}

function isPlainValue(key: string, value: JsonValue): boolean {
  if (typeof value === 'string')
    return key === 'artworkUrl' ? isPlainUrl(value) : isPlainText(value);
  return !Array.isArray(value) || value.every((item: JsonValue) => isPlainValue('', item));
}

function isShareableRelease({ category, metadata }: ReleaseCandidate): boolean {
  const { name, description, bio, attributes } = metadata;
  if (![name, description ?? '', bio ?? ''].every(isPlainText)) return false;
  // Only keys the SDK defines, with the type it defines. A provider's own may hold anything.
  const known = readAttributes(category, attributes);
  return Object.entries(attributes).every(
    ([key, value]) => Object.hasOwn(known, key) && isPlainValue(key, value),
  );
}

/**
 * Whether a page consists of nothing but fields that are known and seen to be harmless. Only such a
 * page may leave this process. Leaving out the rest instead would make an answer depend on where it
 * was cached.
 *
 * `ref` and `nextCursor` belong to the provider and could be anything. They cannot be left out, so the
 * store encrypts what it shares.
 */
export const isShareable = ({ items }: SearchPage): boolean => items.every(isShareableRelease);
