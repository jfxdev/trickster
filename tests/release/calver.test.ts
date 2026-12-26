import { describe, expect, it } from 'vitest';
import { compareCalVer, nextCalVer, parseCalVer } from '../../scripts/release/calver.ts';

const at = (time: string) => new Date(time);

describe('versions of the application', () => {
  it('count the releases of a day, and start again the next day', () => {
    const taken: string[] = [];
    const release = (time: string) => {
      const version = nextCalVer(at(time), taken);
      taken.push(version);
      return version;
    };
    expect(release('2026-12-26T00:00:00Z')).toBe('2026.12.26');
    expect(release('2026-12-26T09:00:00Z')).toBe('2026.12.26.1');
    expect(release('2026-12-26T23:59:59.999Z')).toBe('2026.12.26.2');
    expect(release('2026-12-27T00:00:00Z')).toBe('2026.12.27');
    expect(release('2027-01-01T00:00:00Z')).toBe('2027.01.01');
  });

  it('go by UTC, wherever the clock is', () => {
    expect(nextCalVer(at('2026-12-26T23:30:00-03:00'), [])).toBe('2026.12.27');
    expect(nextCalVer(at('2026-12-27T01:30:00+02:00'), [])).toBe('2026.12.26');
  });

  it('never use a number again, and skip ones that somebody else has used', () => {
    expect(nextCalVer(at('2026-12-26T12:00:00Z'), ['2026.12.26.3'])).toBe('2026.12.26.4');
    expect(nextCalVer(at('2026-12-26T12:00:00Z'), ['2026.12.26.9', '2026.12.26.10'])).toBe(
      '2026.12.26.11',
    );
    expect(nextCalVer(at('2026-12-26T12:00:00Z'), ['latest', 'v1.2.3', '2026.12.25.7'])).toBe(
      '2026.12.26',
    );
  });

  it.each(['2026.12.26', '2026.12.26.1', '2028.02.29'])('%s is one', (text) => {
    expect(parseCalVer(text)).toBeDefined();
  });

  it.each([
    '2026.12.26.0',
    '2026.12.26.01',
    '2026.1.5',
    '2026.02.30',
    '2026.13.01',
    'v2026.12.26',
    '0.2.0',
    '',
  ])('"%s" is none', (text) => {
    expect(parseCalVer(text)).toBeUndefined();
  });

  it('are ordered by day and number, not by text', () => {
    const versions = ['2026.12.26.10', '2026.12.27', '2026.12.26.2', '2026.12.26'];
    expect(versions.sort(compareCalVer)).toEqual([
      '2026.12.26',
      '2026.12.26.2',
      '2026.12.26.10',
      '2026.12.27',
    ]);
    expect(() => compareCalVer('2026.12.26', 'latest')).toThrow('Not a release');
  });
});
