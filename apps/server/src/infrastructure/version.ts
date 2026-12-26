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
  // The version is part of HTTP headers and metrics, so it has to be one word.
  if (typeof version !== 'string' || !/^[\w.+-]+$/.test(version) || typeof revision !== 'string') {
    throw new Error('build.json does not name the version and revision of this build');
  }
  return { version, revision };
}

/** Version of the server, as released. */
export const SERVER_VERSION = readBuild().version;

/** What sources and plugin registries are told: `Trickstarr/2026.12.26.1`. */
export const USER_AGENT = `Trickstarr/${SERVER_VERSION}`;
