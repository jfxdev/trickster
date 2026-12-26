import {
  MAX_SCRAPER_BODY_BYTES,
  providerManifestSchema,
  renderRequestSchema,
  scraperRequestSchema,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { sampleManifestInput } from '../../../tests/support/sample-provider.js';

const target = { host: 'files.sample.example', path: '/search' };
const request = (extra: Record<string, unknown>) =>
  scraperRequestSchema.safeParse({ ...target, ...extra });

describe('scraper requests', () => {
  it.each([
    {},
    { method: 'GET', headers: { accept: 'text/html', 'accept-language': 'pt-BR' } },
    { method: 'POST' },
    { method: 'POST', body: { type: 'form', fields: { q: 'ação' } } },
    { method: 'POST', body: { type: 'json', value: [1, null, { a: true }] } },
    { headers: { 'x-requested-with': 'XMLHttpRequest' } },
  ])('accepts %j', (extra) => {
    expect(request(extra).success).toBe(true);
  });

  it.each([
    { method: 'PUT' },
    { method: 'post' },
    { body: { type: 'form', fields: {} } },
    { method: 'GET', body: { type: 'json', value: 1 } },
    { method: 'POST', body: { type: 'text', value: 'x' } },
    { method: 'POST', body: { type: 'form', fields: { q: 1 } } },
    { method: 'POST', body: { type: 'json', value: { constructor: 1 } } },
    { method: 'POST', body: { type: 'json', value: 'x'.repeat(MAX_SCRAPER_BODY_BYTES) } },
    {
      method: 'POST',
      body: {
        type: 'form',
        fields: Object.fromEntries([1, 2, 3].map((n) => [`f${String(n)}`, 'é'.repeat(5000)])),
      },
    },
    { headers: { Accept: 'text/html' } },
    { headers: { 'user-agent': 'x' } },
    { headers: { cookie: 'a=b' } },
    { headers: { authorization: 'Bearer x' } },
    { headers: { accept: 'a\nb' } },
    { headers: { accept: '' } },
    { headers: { accept: 'x'.repeat(513) } },
    { url: 'https://evil.example/' },
    { waitForSelector: 'a' },
  ])('rejects %#', (extra) => {
    expect(request(extra).success).toBe(false);
  });

  it('keeps a page load to a plain GET with a CSS selector', () => {
    const render = (extra: Record<string, unknown>) =>
      renderRequestSchema.safeParse({ ...target, ...extra }).success;
    expect(render({ waitForSelector: 'a[title="Próximo"] > .x' })).toBe(true);
    expect(render({ waitForSelector: 'css=a >> text=b' })).toBe(false);
    expect(render({ waitForSelector: 'a\u0000' })).toBe(false);
    expect(render({ waitForSelector: '' })).toBe(false);
    expect(render({ method: 'POST' })).toBe(false);
    expect(render({ headers: {} })).toBe(false);
  });
});

describe('declared methods', () => {
  const methods = (httpMethods?: string[]) =>
    providerManifestSchema.safeParse({
      ...sampleManifestInput,
      capabilities: {
        ...sampleManifestInput.capabilities,
        ...(httpMethods === undefined ? {} : { httpMethods }),
      },
    });

  it('are GET only unless the manifest says otherwise', () => {
    expect(methods().data?.capabilities.httpMethods).toEqual(['GET']);
    expect(methods(['GET', 'POST']).success).toBe(true);
    expect(methods([]).success).toBe(false);
    expect(methods(['DELETE']).success).toBe(false);
    expect(methods(['GET', 'GET']).success).toBe(false);
  });
});
