// What an image contains, as seen from inside. Runs in the image itself with its own Node.js, so it uses nothing
// but that. scripts/release/image.ts starts it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface NpmPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

export interface Inventory {
  /** The database of dpkg, as it is. */
  readonly status: string;
  /** Debian packages whose `copyright` file is there. It has their licenses and notices. */
  readonly copyrights: readonly string[];
  readonly npm: readonly NpmPackage[];
}

interface Manifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly license?: unknown;
  readonly licenses?: unknown;
}

export function readInventory(root: string): Inventory {
  const status = readFileSync(join(root, 'var/lib/dpkg/status'), 'utf8');
  const documents = join(root, 'usr/share/doc');
  const copyrights = readdirSync(documents).filter((name) =>
    existsSync(join(documents, name, 'copyright')),
  );

  const npm = new Map<string, NpmPackage>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      // Links lead to packages that are found where they really are.
      if (entry.isDirectory()) visit(path);
      if (!entry.isFile() || entry.name !== 'package.json') continue;
      const { name, version, license, licenses } = JSON.parse(
        readFileSync(path, 'utf8'),
      ) as Manifest;
      // Only what was installed. Others tell Node.js how to read some files, or belong to somebody's benchmarks.
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      if (!directory.endsWith(join('node_modules', name))) continue;
      const stated = license ?? licenses ?? 'none';
      npm.set(`${name}@${version}`, {
        name,
        version,
        license: typeof stated === 'string' ? stated : JSON.stringify(stated),
      });
    }
  };
  visit(join(root, 'app'));
  return { status, copyrights, npm: [...npm.values()] };
}
