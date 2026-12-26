import { describe, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import {
  isExactHostname,
  isExactVersion,
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type ProviderManifestInput,
} from '@trickstarr/sdk';
import { sampleManifestInput } from '../../../tests/support/sample-provider.js';

const parse = (overrides: Record<string, unknown>) =>
  providerManifestSchema.safeParse({ ...sampleManifestInput, ...overrides });

describe('SDK version', () => {
  it('matches the package version', () => {
    expect(SDK_VERSION).toBe(packageJson.version);
  });

  it.each([
    ['^0.2.0', true],
    ['~0.2', true],
    ['^0.1.0', false],
    ['^0.3.0', false],
    ['^1.0.0', false],
    ['*', false],
    ['', false],
    ['>=0.2.0', false],
    ['latest', false],
  ])('range %j is compatible: %s', (range, expected) => {
    expect(isSdkCompatible(range)).toBe(expected);
  });

  it('accepts only exact versions', () => {
    expect(isExactVersion('1.2.3')).toBe(true);
    expect(isExactVersion('v1.2.3')).toBe(false);
    expect(isExactVersion('^1.2.3')).toBe(false);
  });
});

describe('allowed hosts', () => {
  it.each(['catalog.mock.example', 'cdn-1.files.example', 'a.xn--p1ai'])('accepts %s', (host) => {
    expect(isExactHostname(host)).toBe(true);
  });

  it.each([
    'localhost',
    'single',
    '*.example.com',
    'Example.com',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'example.com:443',
    'https://example.com',
    'printer.local',
    'db.internal',
    'x.home.arpa',
    `${'a'.repeat(64)}.example`,
  ])('rejects %s', (host) => {
    expect(isExactHostname(host)).toBe(false);
  });
});

describe('provider manifest', () => {
  it('parses a valid manifest and survives a JSON round trip', () => {
    const manifest = providerManifestSchema.parse(sampleManifestInput);
    expect(providerManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
    expect(Object.isFrozen(manifest)).toBe(true);
  });

  it('accepts local schema references and a deprecation notice', () => {
    const result = parse({
      configSchema: {
        type: 'object',
        properties: { a: { $ref: '#/$defs/a' } },
        $defs: { a: { type: 'string' } },
      },
      deprecation: { since: '2026-01-01', message: 'Use something else', replacementId: 'other' },
    });
    expect(result.success).toBe(true);
  });

  const invalid: [string, Partial<Record<keyof ProviderManifestInput | 'extra', unknown>>][] = [
    ['unknown key', { extra: true }],
    ['future manifest version', { manifestVersion: 2 }],
    ['bad ID', { id: 'Bad_ID' }],
    ['inexact version', { version: '1.x' }],
    ['unbounded SDK range', { sdk: '*' }],
    ['no category', { categories: [] }],
    ['unknown category', { categories: ['music'] }],
    ['duplicate category', { categories: ['movie', 'movie'] }],
    ['no host', { allowedHosts: [] }],
    ['wildcard host', { allowedHosts: ['*.example'] }],
    ['unbounded rate', { ratePolicy: { requestsPerSecond: 1e9, burst: 1, maxConcurrency: 1 } }],
    ['no maintainer', { maintainers: [] }],
    ['non-object config schema', { configSchema: { type: 'string' } }],
    ['missing config schema', { configSchema: undefined }],
    [
      'remote schema reference',
      { configSchema: { type: 'object', allOf: [{ $ref: 'https://evil.example/s.json' }] } },
    ],
    ['non-JSON schema', { configSchema: { type: 'object', check: () => true } }],
  ];

  it.each(invalid)('rejects %s', (_name, overrides) => {
    expect(parse(overrides).success).toBe(false);
  });
});
