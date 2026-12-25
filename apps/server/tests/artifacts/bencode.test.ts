import { describe, expect, it } from 'vitest';
import {
  MAX_DEPTH,
  MAX_KEY_BYTES,
  MAX_VALUES,
  readBencode,
} from '../../src/application/artifacts/bencode.js';

const read = (text: string) => readBencode(Buffer.from(text, 'latin1'));

describe('bencode', () => {
  it('reads every type', () => {
    const value = read('d1:ai-42e1:bl0:3:xyze1:ci0ee');
    expect(value).toMatchObject({ type: 'dictionary' });
    if (value.type !== 'dictionary') return;
    expect([...value.entries.keys()]).toEqual(['a', 'b', 'c']);
    expect(value.entries.get('a')).toEqual({ type: 'integer', value: -42 });
    expect(value.entries.get('b')).toMatchObject({
      items: [{ bytes: Buffer.alloc(0) }, { bytes: Buffer.from('xyz') }],
    });
  });

  it('keeps the original bytes of a nested dictionary', () => {
    const value = read('d4:infod1:xi1eee');
    const info = value.type === 'dictionary' ? value.entries.get('info') : undefined;
    expect(info?.type === 'dictionary' && Buffer.from(info.source).toString()).toBe('d1:xi1ee');
  });

  it.each([
    ['nothing', ''],
    ['an unknown type', 'x'],
    ['data after the end', 'i1ei2e'],
    ['an unfinished number', 'i12'],
    ['an empty number', 'ie'],
    ['a sign alone', 'i-e'],
    ['negative zero', 'i-0e'],
    ['a leading zero', 'i03e'],
    ['a fraction', 'i1.5e'],
    ['a number beyond exact integers', 'i9007199254740992e'],
    ['a string that is too short', '5:abc'],
    ['a string length with a leading zero', '03:abc'],
    ['a string without a colon', '3abc'],
    ['a huge string length', '99999999999999999999:a'],
    ['an unfinished list', 'li1e'],
    ['an unfinished dictionary', 'd1:a'],
    ['a key that is no string', 'di1ei2ee'],
    ['a key without a value', 'd1:ae'],
    ['unsorted keys', 'd1:bi1e1:ai1ee'],
    ['a repeated key', 'd1:ai1e1:ai2ee'],
  ])('refuses %s', (_name, text) => {
    expect(() => read(text)).toThrow(expect.objectContaining({ code: 'INVALID_ARTIFACT' }));
  });

  it('sorts keys as bytes', () => {
    expect(() => read('d1:\x80i1e1:\xffi1ee')).not.toThrow();
    expect(() => read('d1:\xffi1e1:\x80i1ee')).toThrow('sorted');
  });

  it('bounds depth, the number of values and the length of keys', () => {
    const nested = (depth: number) => 'l'.repeat(depth) + 'e'.repeat(depth);
    expect(() => read(nested(MAX_DEPTH))).not.toThrow();
    expect(() => read(nested(MAX_DEPTH + 1))).toThrow('nesting is too deep');
    expect(() => read('l'.repeat(5_000_000))).toThrow('nesting is too deep');
    expect(() => read(`l${'le'.repeat(MAX_VALUES)}e`)).toThrow('too many values');
    const key = 'k'.repeat(MAX_KEY_BYTES + 1);
    expect(() => read(`d${String(key.length)}:${key}i1ee`)).toThrow('key is too long');
  });
});
