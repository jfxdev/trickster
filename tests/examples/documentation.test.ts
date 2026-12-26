import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repository = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repository), 'utf8');

const EXAMPLE = 'tests/examples/minimal-provider/';
const PAGE = 'docs/minimal-provider.md';
const files = readdirSync(fileURLToPath(new URL(EXAMPLE, repository))).sort();

/** The files that the page shows: a heading with the name, and the first code block below it. */
const shown = new Map(
  [...read(PAGE).matchAll(/^## `([^`\n]+)`\n(?:(?!```|## ).*\n)*```\w+\n([^]*?)^```$/gm)].map(
    ([, name = '', code = '']) => [name, code] as const,
  ),
);

describe('the minimal provider in the documentation', () => {
  it('shows every file of the example and no other', () => {
    expect([...shown.keys()].sort()).toEqual(files);
  });

  // To change the example, change the file and copy it to the page.
  it.each(files)('shows %s as it is tested', (name) => {
    expect(shown.get(name)).toBe(read(EXAMPLE + name));
  });

  it('imports only the public packages, its own files and the test runner', () => {
    const imported = files
      .filter((name) => name.endsWith('.ts'))
      .flatMap((name) => [...read(EXAMPLE + name).matchAll(/\b(?:from|import)\b[\s(]*'([^']+)'/g)])
      .map(([, specifier]) => specifier);
    expect(new Set(imported)).toEqual(
      new Set([
        '@trickstarr/sdk',
        '@trickstarr/provider-testing',
        'vitest',
        './manifest.json',
        './provider.js',
      ]),
    );
  });

  it.each([
    ['README.md', '(docs/minimal-provider.md)'],
    ['packages/sdk/README.md', '(../../docs/minimal-provider.md)'],
  ])('is linked from %s', (path, link) => {
    expect(read(path)).toContain(link);
  });
});
