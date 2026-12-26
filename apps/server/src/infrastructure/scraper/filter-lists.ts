import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { AppError } from '../../domain/errors.js';

/** `apps/server/assets/filters`, the same distance from the sources and from the build. */
export const FILTER_DIRECTORY = new URL('../../../assets/filters/', import.meta.url);

const lockSchema = z.strictObject({
  version: z.literal(1),
  lists: z.array(
    z.strictObject({
      name: z.string().regex(/^[a-z0-9-]+\.txt$/),
      url: z.url({ protocol: /^https$/ }),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      license: z.string().min(1),
    }),
  ),
});

export interface FilterLists {
  readonly lists: readonly string[];
  /** Pinned lists that have not been downloaded. */
  readonly missing: readonly string[];
}

function invalid(issue: string): never {
  throw new AppError('ASSETS_INVALID', 'Invalid filter assets', [issue]);
}

function read(location: URL): string | undefined {
  try {
    return readFileSync(location, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return invalid('a filter file cannot be read');
  }
}

/** Loads the built-in list and every downloaded list that matches its pinned digest. */
export function loadFilterLists(directory: URL = FILTER_DIRECTORY): FilterLists {
  const builtIn =
    read(new URL('trickstarr.txt', directory)) ?? invalid('trickstarr.txt is missing');
  const source = read(new URL('filters.lock.json', directory)) ?? invalid('the lock is missing');
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return invalid('the lock is not valid JSON');
  }
  const lock = lockSchema.safeParse(json);
  if (!lock.success) return invalid('the lock is malformed');

  const lists = [builtIn];
  const missing: string[] = [];
  for (const { name, sha256 } of lock.data.lists) {
    const content = read(new URL(`vendor/${name}`, directory));
    if (content === undefined) {
      missing.push(name);
    } else if (createHash('sha256').update(content).digest('hex') !== sha256) {
      return invalid(`${name} does not match its pinned digest`);
    } else {
      lists.push(content);
    }
  }
  return { lists, missing };
}
