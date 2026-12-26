import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import type { JsonValue } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { createProviderCaches } from '../../src/application/cache/provider-caches.js';
import { looksSensitive } from '../../src/application/cache/sensitive.js';
import { createMemoryStore } from '../../src/infrastructure/cache/memory-store.js';
import { sampleManifest } from '../../../../tests/support/sample-provider.js';

function setup() {
  const clock = createFakeClock();
  const logger = createFakeLogger();
  const store = createMemoryStore({ clock, maxBytes: 10_000_000, maxEntries: 100 });
  const caches = createProviderCaches(store, () => logger);
  const cacheOf = (id: string, version = '1.0.0') => caches.create(sampleManifest({ id, version }));
  return { clock, logger, store, cacheOf };
}

describe('the cache of a provider', () => {
  it('keeps values until they expire or are deleted', async () => {
    const { cacheOf, clock } = setup();
    const cache = cacheOf('a');
    await cache.set('k', { list: [1, null] }, 10);
    await expect(cache.get('k')).resolves.toEqual({ list: [1, null] });
    clock.advance(10_000);
    await expect(cache.get('k')).resolves.toBeUndefined();
    await cache.set('k', 1, 10);
    await cache.delete('k');
    await expect(cache.get('k')).resolves.toBeUndefined();
  });

  it('is invisible to other providers and versions', async () => {
    const { cacheOf } = setup();
    await cacheOf('a').set('k', 'mine', 10);
    await expect(cacheOf('b').get('k')).resolves.toBeUndefined();
    await expect(cacheOf('a', '1.0.1').get('k')).resolves.toBeUndefined();
    await expect(cacheOf('a').get('k')).resolves.toBe('mine');
  });

  it('limits the lifetime to a day', async () => {
    const { cacheOf, clock } = setup();
    await cacheOf('a').set('k', 1, 1e9);
    clock.advance(86_400_000);
    await expect(cacheOf('a').get('k')).resolves.toBeUndefined();
  });

  it.each<[string, string, unknown, number]>([
    ['a long key', 'k'.repeat(513), 1, 10],
    ['a large value', 'k', Array.from({ length: 100 }, () => 'x'.repeat(5000)), 10],
    ['something that is not JSON', 'k', new Date(), 10],
    ['a credential', 'k', { url: 'https://cdn.example/a?token=abc123' }, 10],
    ['no lifetime', 'k', 1, 0],
  ])('forgets the old value instead of keeping %s', async (_name, key, value, ttl) => {
    const { cacheOf, store, logger } = setup();
    await cacheOf('a').set('k', 'old', 10);
    await cacheOf('a').set(key, value as JsonValue, ttl);
    await expect(cacheOf('a').get(key)).resolves.toBeUndefined();
    expect(store.stats().entries).toBe(key === 'k' ? 0 : 1);
    expect(JSON.stringify(logger.entries)).not.toContain('abc123');
  });
});

describe('looksSensitive', () => {
  it.each([
    'https://user:pw@host.example/',
    'https://cdn.example/a.jpg?X-Amz-Signature=ab12',
    'https://cdn.example/a.jpg?size=1&Expires=1700000000',
    '/download?passkey=0123456789abcdef',
    'id=4;auth_key=abc',
    'token=abc',
    'Bearer abcdefghijklmnop1234',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln',
    'id-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln',
    // Signed URLs of other services
    'https://cdn.example/a?AWSAccessKeyId=AKIA&x=1',
    'https://cdn.example/a?GoogleAccessId=me',
    'https://blob.example/a?sv=2024&sig=abc',
    'https://cdn.example/a?X-Oss-Signature=abc',
    'https://cdn.example/a?hdnts=st=1~exp=2~hmac=abc',
    'https://cdn.example/a?st=abc&e=1700000000',
    'https://cdn.example/a?md5=abc',
    'https://cdn.example/a?__token__=abc',
    'https://cdn.example/a?rss_token=abc',
    // Escaped, once and twice
    'https://go.example/?u=https%3A%2F%2Fcdn.example%2Fa%3Ftoken%3Dabc',
    'https://go.example/?u=https%253A%252F%252Fcdn.example%252Fa%253Ftoken%253Dabc',
    'https%3a%2f%2fuser%3apw%40host.example',
    String.raw`{"url":"https:\/\/user:pw@host.example"}`,
    // Without a scheme, or not in a URL at all
    '//user:pw@host.example/a',
    'https://tracker.example/0123456789abcdef0123456789abcdef/announce',
    'https://tracker.example/announce/0123456789abcdef0123456789abcdef',
    '{"token":"abc"}',
    String.raw`{\"session_token\": \"abc\"}`,
    'Cookie: sid=1',
    'Set-Cookie: a=b',
    'Authorization: Digest username',
    'x-api-key: abc',
    'password: hunter2',
    `ghp_${'a'.repeat(36)}`,
    'AKIAABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----',
  ])('recognizes %s', (text) => {
    expect(looksSensitive(text)).toBe(true);
    expect(looksSensitive({ a: [null, { b: text }] })).toBe(true);
  });

  it.each([
    { token: 'abc' },
    { session: { 'Access-Token': 'abc' } },
    { list: [{ rssToken: 'abc' }] },
    { 'a.apiKey': 12_345 },
    { cookie: ['a'] },
    { passkey: 'abc' },
    { 'https://host.example/?token=abc': true },
  ])('recognizes the key in %j', (value) => {
    expect(looksSensitive(value)).toBe(true);
  });

  it.each([
    { token: null },
    { tokens: 3, keyboard: 'x', signatureTune: 'x', author: 'x', passage: 'x' },
    { quality: '1080p', languages: ['pt-BR'], year: 2021 },
  ])('accepts the keys in %j', (value) => {
    expect(looksSensitive(value)).toBe(false);
  });

  it.each([
    'The Secret: Dare to Dream',
    '100% Wolf %zz %4',
    'https://art.example/t/p/w500/poster%20one.jpg',
    'https://tracker.example/announce',
    'https://art.example/poster.jpg?size=large',
    'mock:v1:paper-lighthouse',
    'The Token of Basic Expiry: a key secret',
    'mail@example.org',
    'page=2&sort=name',
  ])('accepts %s', (text) => {
    expect(looksSensitive([text, 1, true, null])).toBe(false);
  });

  it('stays fast on hostile text', () => {
    const parts = [
      'a.',
      'a://',
      'eyJ',
      'eyJ-',
      '-',
      'eyJa.',
      '&key',
      'basic ',
      'basic\t\t',
      '//',
      '//a',
      '?a',
      '%25',
      '\\/',
      '"token" ',
      'cookie ',
      '/0a',
    ];
    const texts = parts.map((part) => part.repeat(Math.floor(65_536 / part.length)));
    const startedAt = performance.now();
    expect(looksSensitive(texts)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});
