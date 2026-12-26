// An external provider written only against the packed SDK. All data is synthetic.
import {
  artifactSchema,
  assertActive,
  defineProvider,
  ProviderError,
  providerManifestSchema,
  searchPageSchema,
  type Provenance,
  type ProviderContext,
  type ReleaseCandidateInput,
} from '@trickstarr/sdk';
import manifest from './manifest.json' with { type: 'json' };

const HOST = 'files.external.example';
const CURSOR = /^page:([1-9]\d{0,3})$/;
// The same for a release in every version of this provider, so that clients recognize it.
const REF = new RegExp(`^${manifest.id}:([a-z0-9-]{1,80})$`);

/** What the source says about a release. */
interface Item {
  readonly slug: string;
  readonly title: string;
  readonly year?: number;
  readonly quality?: string;
  readonly region?: string;
  readonly hash?: string;
  readonly seeders?: number;
}

function parse<T>(body: Uint8Array, isExpected: (value: T) => boolean): T {
  try {
    const value = JSON.parse(new TextDecoder().decode(body)) as T;
    if (isExpected(value)) return value;
  } catch {
    // Reported below.
  }
  throw new ProviderError('PARSE_FAILED', 'Unexpected response');
}

/** Says only what the source has said. Everything else stays unknown. */
function describe({ title, year, quality, region, hash }: Item) {
  const provenance: Record<string, Provenance> = { name: 'source' };
  if (hash !== undefined) provenance['infoHash'] = 'source';
  return {
    category: 'movie' as const,
    metadata: {
      name: title,
      description: null,
      bio: null,
      releaseDate: null,
      attributes: {
        ...(year !== undefined && { year }),
        ...(quality !== undefined && { quality }),
        // Not a recommended key, so it carries the ID of the provider.
        ...(region !== undefined && { [`${manifest.id}.region`]: region }),
      },
    },
    infoHash: hash ?? null,
    provenance,
  };
}

function toRelease(item: Item): ReleaseCandidateInput {
  const { provenance, ...described } = describe(item);
  const { slug, seeders } = item;
  return {
    ...described,
    ref: `${manifest.id}:${slug}`,
    sizeBytes: null,
    seeders: seeders ?? null,
    provenance: { ...provenance, ...(seeders !== undefined && { seeders: 'source' }) },
  };
}

async function get({ scraper }: ProviderContext, path: string, query = {}): Promise<Uint8Array> {
  const { status, body } = await scraper.fetch({ host: HOST, path, query });
  if (status === 404) throw new ProviderError('NOT_FOUND', 'The source does not know it');
  if (status !== 200) throw new ProviderError('UNAVAILABLE', 'The source did not answer');
  return body;
}

export default defineProvider({
  // The file is shipped next to the bundle, so the two cannot disagree.
  manifest: providerManifestSchema.parse(manifest),

  async search(query, context) {
    assertActive(context);
    if (query.category !== 'movie') {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', 'Only movies');
    }
    const page = query.cursor === null ? '1' : CURSOR.exec(query.cursor)?.[1];
    if (page === undefined)
      throw new ProviderError('INVALID_CURSOR', 'Not a cursor of this source');
    const { items, next } = parse<{ items: Item[]; next?: number }>(
      await get(context, '/search', { q: query.title, page }),
      (value) => Array.isArray(value.items),
    );
    return searchPageSchema.parse({
      items: items.map(toRelease),
      ...(next !== undefined && { nextCursor: `page:${String(next)}` }),
    });
  },

  async resolve(ref, context) {
    assertActive(context);
    const slug = REF.exec(ref)?.[1];
    if (slug === undefined) throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
    const item = parse<Item>(
      await get(context, `/items/${slug}.json`),
      (value) => typeof value.title === 'string',
    );
    return artifactSchema.parse({
      // Everything the search said, because the server may have forgotten it by now.
      ...describe(item),
      type: 'torrent',
      // Exactly as the source has it. The server computes the info hash from these bytes.
      bytes: await get(context, `/items/${slug}.torrent`),
      expiresAt: null,
    });
  },

  health(context) {
    assertActive(context);
    return Promise.resolve({ status: 'healthy' as const, checkedAt: context.clock.now() });
  },
});
