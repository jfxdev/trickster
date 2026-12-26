import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBuild, SERVER_VERSION, USER_AGENT } from '../src/infrastructure/version.js';

describe('the version of the server', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'trickstarr-version-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true });
  });
  const read = (content?: string) => {
    const file = join(directory, 'build.json');
    if (content !== undefined) writeFileSync(file, content);
    return readBuild(pathToFileURL(file));
  };

  it('is the one that the image was built as', () => {
    expect(read('{"version":"2026.12.26.1","revision":"abc"}')).toEqual({
      version: '2026.12.26.1',
      revision: 'abc',
    });
  });

  it('is no release outside an image', () => {
    expect(read()).toEqual({ version: '0.0.0-dev', revision: 'unknown' });
    expect(SERVER_VERSION).toBe('0.0.0-dev');
    expect(USER_AGENT).toBe('Trickstarr/0.0.0-dev');
  });

  it('is never made up from a damaged file', () => {
    expect(() => read('{"version":1}')).toThrow('build.json');
    // It would end up in a header.
    expect(() => read('{"version":"1\\r\\nx: y","revision":"abc"}')).toThrow('build.json');
    expect(() => read('{')).toThrow(SyntaxError);
  });
});
