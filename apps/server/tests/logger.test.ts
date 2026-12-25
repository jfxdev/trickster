import { describe, expect, it } from 'vitest';
import { createRootLogger, createScopedLogger, scrub } from '../src/infrastructure/logger.js';
import { captureLogs } from '../../../tests/support/env.js';

describe('log scrubbing', () => {
  it.each([
    ['https://user:pw@a.example/p?apikey=K#frag', 'https://a.example/p'],
    ['see https://a.example/p?sig=K now', 'see https://a.example/p now'],
    ['magnet:?xt=urn:btih:abc&tr=https://t.example/passkey', 'magnet:?[REDACTED]'],
    ['plain text', 'plain text'],
  ])('scrubs %s', (input, expected) => {
    expect(scrub(input)).toBe(expected);
  });

  it('bounds the length', () => {
    expect(scrub('x'.repeat(5000))).toHaveLength(2000);
  });

  it('redacts provider fields and keeps the provider identity', () => {
    const logs = captureLogs();
    const logger = createScopedLogger(createRootLogger('debug', logs.destination), 'mock');
    logger.debug('d');
    logger.info('fetched https://a.example/x?token=SECRETVALUE', {
      cookie: 'SECRETVALUE',
      apiKey: 'SECRETVALUE',
      url: 'https://a.example/y?k=SECRETVALUE',
      count: 1,
      providerId: 'spoofed',
    });
    logger.warn('w');
    logger.error('e');

    expect(logs.lines).toHaveLength(4);
    expect(logs.text()).not.toContain('SECRETVALUE');
    expect(JSON.parse(logs.lines[1] ?? '{}')).toMatchObject({
      providerId: 'mock',
      cookie: '[REDACTED]',
      url: 'https://a.example/y',
      count: 1,
    });
  });

  it('serializes requests without queries or headers', () => {
    const logs = captureLogs();
    const root = createRootLogger('info', logs.destination);
    root.info(
      {
        req: {
          method: 'GET',
          url: '/api?apikey=SECRETVALUE',
          headers: { 'x-api-key': 'SECRETVALUE' },
        },
        res: { statusCode: 200 },
        headers: { authorization: 'SECRETVALUE' },
      },
      'x',
    );
    expect(logs.text()).not.toContain('SECRETVALUE');
    expect(logs.text()).toContain('"path":"/api"');
    createScopedLogger(root).info('service');
    expect(logs.lines.at(-1)).not.toContain('providerId');
  });
});
