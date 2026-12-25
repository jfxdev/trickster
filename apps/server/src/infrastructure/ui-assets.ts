import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { StaticAsset, StaticAssets } from '../application/ports.js';
import { AppError } from '../domain/errors.js';

/** Where the build of `apps/web` puts its files, in the repository and in the image. */
export const UI_DIRECTORY = fileURLToPath(new URL('../../../web/dist', import.meta.url));

const TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function read(file: string, path: string): StaticAsset {
  const contentType = TYPES[extname(path)];
  if (contentType === undefined) {
    throw new AppError('CONFIG_INVALID', 'The web UI contains a file of an unknown type');
  }
  const body = readFileSync(file);
  const gzip = gzipSync(body, { level: 9 });
  return Object.freeze({
    body,
    ...(gzip.length < body.length ? { gzip } : {}),
    contentType,
    // Vite names the files in this directory after their content.
    immutable: path.startsWith('assets/'),
  });
}

/**
 * Reads the compiled web UI once. Requests only choose among these files, so no path from outside ever
 * reaches the file system. `undefined` if it has not been built.
 */
export function loadUiAssets(directory: string): StaticAssets | undefined {
  if (!existsSync(join(directory, 'index.html'))) return undefined;
  const assets = new Map(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        return [relative(directory, file).split(sep).join('/'), file] as const;
      })
      // The build keeps its own records in such places.
      .filter(([path]) => !/(^|\/)\./.test(path))
      .map(([path, file]) => [path, read(file, path)] as const),
  );
  return Object.freeze<StaticAssets>({ find: (path) => assets.get(path) });
}
