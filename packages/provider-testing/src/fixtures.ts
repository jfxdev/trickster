import { readFileSync } from 'node:fs';

/** Reads a UTF-8 fixture, typically `readFixture(new URL('../fixtures/a.json', import.meta.url))`. */
export function readFixture(location: URL): string {
  return readFileSync(location, 'utf8');
}
