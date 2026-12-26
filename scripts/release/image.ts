// Looks into an image that is loaded into Docker, and asks Debian for the sources of its packages.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Inventory } from './inventory.ts';

type Run = (
  command: string,
  args: readonly string[],
  input?: string,
) => { toString(encoding?: 'utf8'): string };

const execute: Run = (command, args, input = '') =>
  execFileSync(command, args, {
    input,
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'],
  });

/**
 * Lets apt of the image download the indexes of sources, from the same dated archive its packages came from. apt
 * checks the signature with the key of Debian that is in the image. Nothing of this is kept.
 */
const READ_INDEXES = `set -eu
sed -i 's/^Types: deb$/Types: deb-src/' /etc/apt/sources.list.d/debian.sources
printf 'Acquire::https::CaInfo "/run/ca.crt";\\nAcquire::Retries "5";\\nAPT::Update::Error-Mode "any";\\n' \\
  > /etc/apt/apt.conf.d/99sources
apt-get update >&2
indexes=$(apt-get indextargets --format '$(REPO_URI) $(FILENAME)' 'Created-By: Sources')
test -n "$indexes"
echo "$indexes" | while read -r repository file; do
  printf '\\nTrickstarr-Repository: %s\\n\\n' "$repository"
  /usr/lib/apt/apt-helper cat-file "$file"
done
`;

export interface ImageTools {
  inventory(image: string): Inventory;
  /** The signed indexes of source packages, each after a line that says where it is from. */
  sourceIndexes(image: string): string;
  /** The SBOM in an OCI archive that scripts/container-build.sh made. */
  sbom(archive: string): unknown;
}

interface Descriptor {
  readonly digest: string;
  readonly annotations?: Readonly<Record<string, string>>;
}

export function createImageTools(
  certificates = '/etc/ssl/certs/ca-certificates.crt',
  run: Run = execute,
): ImageTools {
  const isolated = ['run', '--rm', '--interactive', '--security-opt', 'no-new-privileges'];
  return {
    inventory(image) {
      const script = fileURLToPath(new URL('./inventory.ts', import.meta.url));
      const answer = run('docker', [
        ...isolated,
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        `--volume=${script}:/run/inventory.ts:ro`,
        '--entrypoint=node',
        image,
        '--input-type=module',
        '--eval',
        `import { readInventory } from '/run/inventory.ts';
         process.stdout.write(JSON.stringify(readInventory('/')));`,
      ]);
      return JSON.parse(answer.toString()) as Inventory;
    },
    sourceIndexes: (image) =>
      run(
        'docker',
        [
          ...isolated,
          '--user=0',
          `--volume=${certificates}:/run/ca.crt:ro`,
          '--entrypoint=/bin/sh',
          image,
          '-s',
        ],
        READ_INDEXES,
      ).toString(),
    sbom(archive) {
      const read = (path: string): unknown =>
        JSON.parse(run('tar', ['-xOf', archive, path]).toString());
      const blob = ({ digest }: Descriptor) => read(`blobs/${digest.replace(':', '/')}`);
      const { manifests: [index] = [] } = read('index.json') as { manifests?: Descriptor[] };
      if (index === undefined) throw new Error(`${archive} has no image`);
      const { manifests = [] } = blob(index) as { manifests?: Descriptor[] };
      for (const entry of manifests) {
        if (entry.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest') continue;
        const { layers = [] } = blob(entry) as { layers?: Descriptor[] };
        const document = layers.find(({ annotations }) =>
          annotations?.['in-toto.io/predicate-type']?.startsWith('https://spdx.dev/'),
        );
        if (document !== undefined) return blob(document);
      }
      throw new Error(`${archive} has no SBOM`);
    },
  };
}
