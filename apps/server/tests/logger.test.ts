import { describe, expect, it } from 'vitest';
import {
  createRootLogger,
  createScopedLogger,
  describeError,
  scrub,
} from '../src/infrastructure/logger.js';
import { captureLogs } from '../../../tests/support/env.js';

describe('log scrubbing', () => {
  it.each([
    ['https://user:pw@a.example/p?apikey=K#frag', 'https://a.example/p'],
    ['see https://a.example/p?sig=K now', 'see https://a.example/p now'],
    ['magnet:?xt=urn:btih:abc&tr=https://t.example/passkey', 'magnet:?[REDACTED]'],
    ['plain text', 'plain text'],
    ['Authorization: Basic dXNlcjpwdw== and more', 'Authorization: [REDACTED]'],
    ['{"cookie":"a=1; b=2"}', '{"cookie": [REDACTED]'],
    ['sent Bearer abcdef.ghijkl-123 to it', 'sent Bearer [REDACTED] to it'],
    ['at /torznab/api?t=caps&apikey=K&q=x', 'at /torznab/api'],
    ['GET /search?q=private failed', 'GET /search failed'],
    ['"/search?private", search?q=private', '"/search", search'],
    ['is it a/b? yes? a?b', 'is it a/b? yes? a?b'],
    ['with apikey=K&q=x', 'with apikey=[REDACTED]&q=x'],
    ['{"access_token":"a b","n":1}', '{"access_token":[REDACTED],"n":1}'],
    ["my-api-key = 'a b' failed", 'my-api-key = [REDACTED] failed'],
    ['the basic idea and a token that expired', 'the basic idea and a token that expired'],
  ])('scrubs %s', (input, expected) => {
    expect(scrub(input)).toBe(expected);
  });

  it('bounds the length', () => {
    expect(scrub('x'.repeat(5000))).toHaveLength(2000);
  });

  it.each(['a-', 'token', 'a://', 'basic ', 'cookie:', 'pass-word ', '/?', 'a?', '?a='])(
    'takes no long time for many repetitions of "%s"',
    (part) => {
      const started = performance.now();
      scrub(part.repeat(20_000));
      expect(performance.now() - started).toBeLessThan(500);
    },
  );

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

  it('writes levels as words and times as ISO 8601', () => {
    const logs = captureLogs();
    createRootLogger('info', logs.destination).child({ part: 'x' }).warn('w');
    const line = JSON.parse(logs.lines[0] ?? '{}') as { time: string };
    expect(line).toMatchObject({ level: 'warn', part: 'x', msg: 'w' });
    expect(new Date(line.time).toISOString()).toBe(line.time);
  });

  it('never writes the message of an error, however a library logs it', () => {
    const logs = captureLogs();
    const root = createRootLogger('info', logs.destination);
    const error = new Error('read SECRETVALUE');
    root.error(error);
    root.error({ err: error });
    root.error({ err: error }, 'hook failed at /x?apikey=SECRETVALUE');
    root.info('no hook at /x?apikey=SECRETVALUE');
    root.info({ count: 1 });

    expect(logs.text()).not.toContain('SECRETVALUE');
    const lines = logs.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map(({ msg }) => msg)).toEqual([
      'error',
      'error',
      'hook failed at /x',
      'no hook at /x',
      undefined,
    ]);
    expect(lines[0]).toMatchObject({ err: { type: 'Error' } });
    expect(describeError('SECRETVALUE')).toEqual({ type: 'string', stack: [] });
  });

  it('scrubs the fields of every line, whoever writes it', () => {
    const logs = captureLogs();
    const root = createRootLogger('info', logs.destination);
    const fields = { apiKey: 'SECRETVALUE', headers: { 'x-api-key': 'SECRETVALUE' }, count: 1 };
    root.child({ part: 'x' }).info({ ...fields, at: '/x?q=SECRETVALUE' }, 'x');
    expect(logs.text()).not.toContain('SECRETVALUE');
    expect(JSON.parse(logs.lines[0] ?? '{}')).toMatchObject({
      apiKey: '[REDACTED]',
      headers: '[OMITTED]',
      at: '/x',
      count: 1,
    });
  });

  it('names the route of a request instead of its path', () => {
    const logs = captureLogs();
    const root = createRootLogger('info', logs.destination);
    const url = '/api/v1/releases/RELEASE/resolve';
    root.info({ req: { url, routeOptions: { url: '/api/v1/releases/:id/resolve' } } }, 'x');
    root.info({ req: { url, routeOptions: {} } }, 'x');
    expect(logs.text()).not.toContain('RELEASE');
    expect(logs.lines[1]).toContain('"path":"unmatched"');
  });

  it('omits fields that the contract does not allow, and lets nobody choose the request', () => {
    const logs = captureLogs();
    const root = createRootLogger('info', logs.destination);
    const logger = createScopedLogger(root, 'mock', () => 'request-1');
    const fields = { nested: { deep: 'SECRETVALUE' }, requestId: 'spoofed', none: null };
    logger.info('x', fields as never);
    expect(JSON.parse(logs.lines[0] ?? '{}')).toMatchObject({
      nested: '[OMITTED]',
      requestId: 'request-1',
      none: null,
    });
  });
});
