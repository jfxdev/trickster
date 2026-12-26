// Publishes the tested tarballs of the SDK and the testing toolkit. They have versions of their own (SemVer),
// and npm keeps every version for good, so what exists is compared and never published again.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageTarget } from './gate.ts';

export const PACKAGES: Readonly<Record<PackageTarget, string>> = {
  sdk: '@trickstarr/sdk',
  'provider-testing': '@trickstarr/provider-testing',
};

export interface PublishedVersion {
  readonly integrity: string;
  readonly provenance: boolean;
}

export interface Npm {
  /** All versions of a package; `undefined` if there is no such package. */
  versions(name: string): Promise<ReadonlyMap<string, PublishedVersion> | undefined>;
  publish(tarball: string, tag: string): void;
}

export function createNpm(
  options: { readonly url?: string; readonly request?: typeof fetch } = {},
): Npm {
  const { url = 'https://registry.npmjs.org', request = fetch } = options;
  return {
    async versions(name) {
      const response = await request(`${url}/${name.replace('/', '%2f')}`, {
        headers: { 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`npm answered ${String(response.status)} for ${name}`);
      const { versions = {} } = (await response.json()) as {
        versions?: Record<
          string,
          { dist: { integrity: string; attestations?: { provenance?: unknown } } }
        >;
      };
      return new Map(
        Object.entries(versions).map(([version, { dist }]) => [
          version,
          { integrity: dist.integrity, provenance: dist.attestations?.provenance !== undefined },
        ]),
      );
    },
    publish(tarball, tag) {
      execFileSync(
        'npm',
        ['publish', tarball, '--provenance', '--access', 'public', '--tag', tag],
        {
          stdio: 'inherit',
        },
      );
    },
  };
}

type Parts = readonly [number, number, number, string | undefined];

function parts(version: string): Parts {
  const [, major, minor, patch, rest] = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(version) ?? [];
  if (major === undefined) throw new Error(`Not an exact SemVer version: "${version}"`);
  return [Number(major), Number(minor), Number(patch), rest];
}

/** `latest` never goes back to a lower version, and never to a prerelease. */
export function distTag(
  version: string,
  published: Iterable<string>,
): 'latest' | 'next' | 'previous' {
  const own = parts(version);
  if (own[3] !== undefined) return 'next';
  for (const other of published) {
    const [major, minor, patch, rest] = parts(other);
    const difference = major - own[0] || minor - own[1] || patch - own[2];
    if (rest === undefined && difference > 0) return 'previous';
  }
  return 'latest';
}

export interface PublishOptions {
  readonly npm: Npm;
  /** With the tarballs and their SHA256SUMS. */
  readonly directory: string;
  /** In this order. The toolkit depends on the SDK. */
  readonly targets: readonly PackageTarget[];
  readonly log: (line: string) => void;
  readonly wait: (milliseconds: number) => Promise<void>;
}

/** A new version may take a while to appear at npm. */
const CHECKS = 20;
const INTERVAL_MS = 6_000;

export async function publishPackages(options: PublishOptions): Promise<void> {
  const { npm, directory, log, wait } = options;
  const sums = new Map(
    readFileSync(join(directory, 'SHA256SUMS'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const [sum = '', file = ''] = line.split(/ +/);
        return [file, sum] as const;
      }),
  );

  /** A tested tarball, and whether npm has exactly that. */
  const tested = (target: PackageTarget) => {
    const name = PACKAGES[target];
    const prefix = `${name.slice(1).replace('/', '-')}-`;
    const file = [...sums.keys()].find(
      (entry) => entry.startsWith(prefix) && entry.endsWith('.tgz'),
    );
    if (file === undefined) throw new Error(`There is no tarball of ${name}`);
    const version = file.slice(prefix.length, -'.tgz'.length);
    const tarball = join(directory, file);
    const content = readFileSync(tarball);
    if (createHash('sha256').update(content).digest('hex') !== sums.get(file)) {
      throw new Error(`${file} is not the tarball that was tested`);
    }
    const integrity = `sha512-${createHash('sha512').update(content).digest('base64')}`;

    const verify = async (): Promise<boolean> => {
      const found = (await npm.versions(name))?.get(version);
      if (found === undefined) return false;
      if (found.integrity !== integrity) {
        throw new Error(
          `npm has other content as ${name}@${version}. Publish it under a new version.`,
        );
      }
      if (!found.provenance) throw new Error(`npm has no provenance for ${name}@${version}`);
      return true;
    };
    return { name, version, tarball, verify };
  };

  // Its tests ran with the SDK next to it, but whoever installs the toolkit gets the SDK that npm has.
  if (options.targets.includes('provider-testing') && !options.targets.includes('sdk')) {
    const { name, version, verify } = tested('sdk');
    if (!(await verify())) throw new Error(`npm does not have ${name}@${version} for the toolkit`);
  }

  for (const target of options.targets) {
    const { name, version, tarball, verify } = tested(target);
    if (await verify()) {
      log(`${name}@${version} is already published`);
      continue;
    }
    const existing = await npm.versions(name);
    const tag = distTag(version, existing?.keys() ?? []);
    let failure: unknown;
    try {
      npm.publish(tarball, tag);
    } catch (error) {
      // npm may have accepted it before the answer was lost. Only what it has now counts.
      failure = error;
    }
    let done = false;
    for (let check = 0; !done && check < (failure === undefined ? CHECKS : 2); check += 1) {
      if (check > 0) await wait(INTERVAL_MS);
      done = await verify();
    }
    if (!done) throw new Error(`${name}@${version} was not published`, { cause: failure });
    log(`${name}@${version} is published with the tag ${tag}`);
  }
}
