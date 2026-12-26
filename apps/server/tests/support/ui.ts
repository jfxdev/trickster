import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PASSWORD } from '../../../../tests/support/env.js';
import type { SessionStateDto } from '../../src/contract.js';

export const PAGE = '<!doctype html><head><base href="./" /></head><body>page-of-the-ui</body>';
export const SCRIPT = `export const text = '${'trickstarr '.repeat(40)}';`;

/** What a build of the web UI looks like to the server. */
export function uiDirectory(files: Readonly<Record<string, string>> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-ui-'));
  const all = {
    'index.html': PAGE,
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg" />',
    'assets/index-abc.js': SCRIPT,
    'assets/index-abc.css': 'p{}',
    '.vite/license.md': 'notices',
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return {
    directory,
    remove: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

type Headers = Readonly<Record<string, string>>;

export const login = (
  app: Pick<FastifyInstance, 'inject'>,
  password = PASSWORD,
  headers: Headers = {},
) => app.inject({ method: 'POST', url: '/ui/api/session', payload: { password }, headers });

/** The headers with which the page sends its requests after signing in. */
export async function signedIn(app: Pick<FastifyInstance, 'inject'>) {
  const response = await login(app);
  const state = response.json<SessionStateDto>();
  const [cookie = ''] = String(response.headers['set-cookie']).split(';');
  return { cookie, read: { cookie }, write: { cookie, 'x-csrf-token': state.csrfToken ?? '' } };
}
