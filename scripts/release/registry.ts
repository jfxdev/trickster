// The container registry, through skopeo, which copies images byte for byte.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export interface ImageLabels {
  readonly version?: string | undefined;
  readonly revision?: string | undefined;
}

export interface Registry {
  /** Digest behind a tag or digest; `undefined` if the registry says that there is none. */
  digest(reference: string): string | undefined;
  tags(): readonly string[];
  labels(digest: string): ImageLabels;
  archive(path: string): { readonly digest: string; readonly labels: ImageLabels };
  /** Uploads an archive without a tag. Nobody finds it unless they know the digest. */
  push(path: string, digest: string): void;
  /** The same for an OCI layout in a directory. What the registry has already is not sent again. */
  pushLayout(directory: string, digest: string): void;
  tag(digest: string, tag: string): void;
  /** The configuration behind a digest, as it was uploaded. */
  config(digest: string): string;
}

type Run = (args: readonly string[]) => Buffer;

const skopeo: Run = (args) =>
  execFileSync('skopeo', args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const MISSING = /manifest unknown|name unknown|not found|repository name not known/i;
const PREFIX = 'org.opencontainers.image.';

function messageOf(error: unknown): string {
  const { stderr, message } = error as { stderr?: Buffer; message?: string };
  return `${stderr?.toString() ?? ''}${message ?? ''}`;
}

/** `insecure` is for a registry on this computer, in tests. */
export function createRegistry(image: string, insecure = false, run: Run = skopeo): Registry {
  const at = (reference: string) =>
    `docker://${image}${reference.startsWith('sha256:') ? '@' : ':'}${reference}`;
  const tls = insecure ? ['--tls-verify=false'] : [];
  const tlsOf = (side: string) => (insecure ? [`--${side}-tls-verify=false`] : []);

  const digest = (location: string, options: string[]): string =>
    `sha256:${createHash('sha256')
      .update(run(['inspect', ...options, '--raw', location]))
      .digest('hex')}`;
  const labels = (location: string, options: string[]): ImageLabels => {
    const { config } = JSON.parse(
      run([
        '--override-os',
        'linux',
        '--override-arch',
        'amd64',
        'inspect',
        ...options,
        '--config',
        location,
      ]).toString(),
    ) as { config?: { Labels?: Record<string, string> } };
    return {
      version: config?.Labels?.[`${PREFIX}version`],
      revision: config?.Labels?.[`${PREFIX}revision`],
    };
  };

  const upload = (location: string, expected: string): void => {
    run([
      'copy',
      '--quiet',
      '--all',
      '--preserve-digests',
      ...tlsOf('dest'),
      location,
      at(expected),
    ]);
  };

  return {
    digest(reference) {
      try {
        return digest(at(reference), tls);
      } catch (error) {
        if (MISSING.test(messageOf(error))) return undefined;
        // Not being allowed to look is not the same as nothing being there.
        throw new Error(`Cannot read ${at(reference)}: ${messageOf(error)}`, { cause: error });
      }
    },
    tags() {
      try {
        const answer = JSON.parse(run(['list-tags', ...tls, `docker://${image}`]).toString()) as {
          Tags?: string[];
        };
        return answer.Tags ?? [];
      } catch (error) {
        if (MISSING.test(messageOf(error))) return [];
        throw new Error(`Cannot list the tags of ${image}: ${messageOf(error)}`, { cause: error });
      }
    },
    labels: (reference) => labels(at(reference), tls),
    archive: (path) => ({
      digest: digest(`oci-archive:${path}`, []),
      labels: labels(`oci-archive:${path}`, []),
    }),
    push: (path, expected) => {
      upload(`oci-archive:${path}`, expected);
    },
    pushLayout: (directory, expected) => {
      upload(`oci:${directory}`, expected);
    },
    config: (reference) => run(['inspect', ...tls, '--config', '--raw', at(reference)]).toString(),
    tag(source, tag) {
      run([
        'copy',
        '--quiet',
        '--all',
        '--preserve-digests',
        ...tlsOf('src'),
        ...tlsOf('dest'),
        at(source),
        at(tag),
      ]);
    },
  };
}
