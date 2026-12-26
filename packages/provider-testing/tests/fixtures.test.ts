import { readFixture } from '@trickstarr/provider-testing';
import { expect, it } from 'vitest';

it('reads a fixture file', () => {
  expect(readFixture(new URL('../package.json', import.meta.url))).toContain('provider-testing');
});
