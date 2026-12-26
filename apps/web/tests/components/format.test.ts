import { describe, expect, it } from 'vitest';
import {
  fileName,
  formatBytes,
  formatCount,
  formatDuration,
  formatTime,
  formatValue,
} from '../../src/app/format.js';
import { errorTitle, providerLabel, truncationText } from '../../src/app/labels.js';
import { isUnprotected } from '../../src/app/transport.js';
import { provider } from '../support/data.js';

describe('formats', () => {
  it.each([
    [null, '—'],
    [0, '0 B'],
    [999, '999 B'],
    [1000, '1 KB'],
    [999_499, '999 KB'],
    [999_500, '1 MB'],
    [1_460_000_000, '1.46 GB'],
    [12_345_678_901, '12.3 GB'],
    [5e18, '5000 PB'],
  ])('writes %s bytes as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });

  it.each([
    [0, '1 s'],
    [59_001, '1 min'],
    [90_000, '2 min'],
    [3_600_000, '1 h'],
    [86_400_000, '1 d'],
  ])('writes %s ms as %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it.each([
    [null, '—'],
    ['', '—'],
    [0, '0'],
    [false, 'false'],
    [['en', 'pt-BR'], 'en, pt-BR'],
    [[], '[]'],
    [[1, { a: null }], '[1,{"a":null}]'],
    [{ a: 1 }, '{"a":1}'],
  ])('writes the metadata %j as %s', (value, text) => {
    expect(formatValue(value)).toBe(text);
  });

  it('keeps unknown apart from zero', () => {
    expect(formatCount(null)).toBe('—');
    expect(formatCount(0)).toBe('0');
    expect(formatCount(1204)).toBe('1,204');
    expect(formatTime('2026-01-01T10:00:00.000Z')).toContain('2026');
  });

  it.each([
    ['The Paper Lighthouse', 'The Paper Lighthouse.torrent'],
    ['../../etc/passwd', 'etcpasswd.torrent'],
    ['a:b*c?"<>|\n d', 'abc d.torrent'],
    ['Água  viva', 'Agua viva.torrent'],
    ['紙の灯台', 'release.torrent'],
    ['x'.repeat(300), `${'x'.repeat(120)}.torrent`],
  ])('makes a file name of %j', (name, file) => {
    expect(fileName(name, 'torrent')).toBe(file);
  });
});

describe('labels', () => {
  it('puts what the service does before how the source behaves', () => {
    expect(providerLabel(provider('a', { health: 'blocked' })).text).toBe('Blocked');
    expect(providerLabel(provider('a', { lifecycle: 'draining', health: 'healthy' })).text).toBe(
      'Stopping',
    );
    expect(providerLabel(provider('a', { lifecycle: 'disabled' })).tone).toBe('neutral');
  });

  it('has words for codes it does not know', () => {
    expect(errorTitle('RATE_LIMITED')).toBe('The source limits requests');
    expect(errorTitle('NEW_CODE')).toBe('Something went wrong');
    expect(truncationText('depth-limit')).toContain('limit');
    expect(truncationText('new-reason')).toBe('Cut short');
  });
});

it.each([
  ['https:', 'trickstarr.example', false],
  ['http:', 'localhost', false],
  ['http:', 'app.localhost', false],
  ['http:', '127.0.0.1', false],
  ['http:', '[::1]', false],
  ['http:', '192.168.1.2', true],
  ['http:', 'localhost.example', true],
])('knows whether %s//%s can be read by others: %s', (protocol, hostname, expected) => {
  expect(isUnprotected({ protocol, hostname })).toBe(expected);
});
