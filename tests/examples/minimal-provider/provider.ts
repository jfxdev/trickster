import {
  artifactSchema,
  assertActive,
  defineProvider,
  ProviderError,
  providerManifestSchema,
  searchPageSchema,
  type ProviderContext,
} from '@trickstarr/sdk';
import manifest from './manifest.json' with { type: 'json' };

const HOST = 'films.minimal.example';
const ID = /^[a-z0-9-]{1,64}$/;
const REF_PREFIX = 'minimal:';

/** What the source says about a film. */
interface Film {
  readonly id: string;
  readonly title: string;
  readonly year: number | null;
  readonly magnet: string;
}

function isFilm(value: unknown): value is Film {
  if (typeof value !== 'object' || value === null) return false;
  const { id, title, year, magnet } = value as Record<string, unknown>;
  return (
    typeof id === 'string' &&
    ID.test(id) &&
    typeof title === 'string' &&
    (year === null || typeof year === 'number') &&
    typeof magnet === 'string'
  );
}

/** Requests a path and reads the answer. What cannot be read means that the source has changed. */
async function get<T>(
  { scraper }: ProviderContext,
  path: string,
  query: Record<string, string>,
  read: (json: unknown) => T,
): Promise<T> {
  // Rate limits, refusals and challenges reject here. They are for the server to handle.
  const { status, body } = await scraper.fetch({ host: HOST, path, query });
  if (status === 404) throw new ProviderError('NOT_FOUND', 'The source does not have it');
  if (status !== 200) throw new ProviderError('UNAVAILABLE', 'The source did not answer');
  try {
    return read(JSON.parse(new TextDecoder().decode(body)));
  } catch (cause) {
    throw new ProviderError('PARSE_FAILED', 'Unexpected response', { cause });
  }
}

/** The same for search and resolve. What the source does not say stays unknown. */
function describe({ title, year }: Film) {
  return {
    category: 'movie' as const,
    metadata: {
      name: title,
      description: null,
      bio: null,
      releaseDate: null,
      attributes: year === null ? {} : { year },
    },
    infoHash: null,
    provenance: {
      name: 'source' as const,
      ...(year === null ? {} : { 'attributes.year': 'source' as const }),
    },
  };
}

export default defineProvider({
  manifest: providerManifestSchema.parse(manifest),

  async search(query, context) {
    assertActive(context);
    if (query.category !== 'movie') {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', 'Only movies');
    }
    // Without pagination there are no cursors, so this one is not ours.
    if (query.cursor !== null) throw new ProviderError('INVALID_CURSOR', 'Unknown cursor');
    return get(context, '/films', { title: query.title }, (films) => {
      if (!Array.isArray(films) || !films.every(isFilm)) throw new Error('Not a list of films');
      return searchPageSchema.parse({
        items: films.slice(0, query.pageSize).map((film) => ({
          ...describe(film),
          ref: `${REF_PREFIX}${film.id}`,
          sizeBytes: null,
          seeders: null,
        })),
      });
    });
  },

  async resolve(ref, context) {
    assertActive(context);
    const id = ref.slice(REF_PREFIX.length);
    if (!ref.startsWith(REF_PREFIX) || !ID.test(id)) {
      throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
    }
    return get(context, `/films/${id}`, {}, (film) => {
      if (!isFilm(film)) throw new Error('Not a film');
      return artifactSchema.parse({
        ...describe(film),
        type: 'magnet',
        uri: film.magnet,
        expiresAt: null,
      });
    });
  },

  async health(context) {
    assertActive(context);
    return get(context, '/status', {}, () => ({
      status: 'healthy',
      checkedAt: context.clock.now(),
    }));
  },
});
