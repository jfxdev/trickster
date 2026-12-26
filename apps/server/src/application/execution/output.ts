import {
  artifactSchema,
  providerHealthSchema,
  searchPageSchema,
  type Artifact,
  type ProviderHealth,
  type ProviderManifest,
  type SearchPage,
  type SearchQuery,
} from '@trickstarr/sdk';

const MAX_REPORTED_ISSUES = 5;

/** A provider broke the contract. The message says where, and never repeats a value. */
export class InvalidOutput extends Error {
  override readonly name = 'InvalidOutput';
}

interface Schema<T> {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: readonly {
            readonly path: readonly PropertyKey[];
            readonly code: string;
          }[];
        };
      };
}

function read<T>(schema: Schema<T>, output: unknown): T {
  const parsed = schema.safeParse(output);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .slice(0, MAX_REPORTED_ISSUES)
    .map(({ path, code }) => `${path.map(String).join('.') || 'output'}: ${code}`);
  throw new InvalidOutput(issues.join(', '));
}

export function readSearchPage(
  output: unknown,
  query: SearchQuery,
  { capabilities }: ProviderManifest,
): SearchPage {
  const page = read(searchPageSchema, output);
  if (page.items.length > query.pageSize) {
    throw new InvalidOutput('items: more than the requested page size');
  }
  if (page.items.some((item) => item.category !== query.category)) {
    throw new InvalidOutput('items: category differs from the query');
  }
  if (page.nextCursor !== undefined && capabilities.pagination.mode === 'none') {
    throw new InvalidOutput('nextCursor: the manifest declares no pagination');
  }
  return page;
}

export function readArtifact(output: unknown): Artifact {
  const artifact = read(artifactSchema, output);
  // The schema keeps the provider's own buffer, which it could still change.
  return artifact.type === 'torrent'
    ? Object.freeze({ ...artifact, bytes: new Uint8Array(artifact.bytes) })
    : artifact;
}

export function readHealth(output: unknown): ProviderHealth {
  return read(providerHealthSchema, output);
}
