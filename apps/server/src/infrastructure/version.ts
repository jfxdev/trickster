import { readFileSync } from 'node:fs';

export interface Build {
  /** Calendar version of a release, or `0.0.0-dev`. */
  readonly version: string;
  readonly revision: string;
}

const DEVELOPMENT: Build = { version: '0.0.0-dev', revision: 'unknown' };

/**
 * The build of the image writes this file, because a version only exists once a release has been decided on.
 * Without it, this is not a release. See docs/adr/030-continuous-release.md.
 */
export function readBuild(file: URL = new URL('../../build.json', import.meta.url)): Build {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return DEVELOPMENT;
  }
  const { version, revision } = JSON.parse(text) as Partial<Record<keyof Build, unknown>>;
  if (typeof version !== 'string' || typeof revision !== 'string') {
    throw new Error('build.json does not name the version and revision of this build');
  }
  return { version, revision };
}

/** Version of the server, as released. */
export const SERVER_VERSION = readBuild().version;
