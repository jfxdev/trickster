# A minimal provider

A whole provider for one invented source: movies, no pagination, magnet links. It is written against the public
entry points of `@trickstarr/sdk` and `@trickstarr/provider-testing`. The host is a reserved name that never
resolves, and all data is made up.

The three files are in [`tests/examples/minimal-provider`](../tests/examples/minimal-provider). CI type-checks them, runs
the conformance checks without a network, and fails if this page shows anything else.

## `manifest.json`

Plain data, shipped next to the bundle. The [SDK reference](../packages/sdk/README.md#manifest) explains the fields.

```json
{
  "manifestVersion": 1,
  "id": "minimal",
  "version": "1.0.0",
  "sdk": "^0.2.0",
  "categories": ["movie"],
  "capabilities": {
    "transports": ["http"],
    "pagination": { "mode": "none" },
    "searchFields": []
  },
  "allowedHosts": ["films.minimal.example"],
  "ratePolicy": { "requestsPerSecond": 1, "burst": 1, "maxConcurrency": 1 },
  "cachePolicy": { "searchTtlSeconds": 300, "emptyTtlSeconds": 30, "healthTtlSeconds": 30 },
  "configSchema": { "type": "object", "additionalProperties": false },
  "maintainers": [{ "name": "Example maintainer" }]
}
```

## `provider.ts`

```ts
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
```

## `provider.test.ts`

The [conformance checks](../packages/provider-testing/README.md) need a normal, an empty and a malformed answer to a
search, and the answers for `resolve` and `health`. A provider with pagination also needs its pages.

```ts
import { describeProviderConformance } from '@trickstarr/provider-testing';
import { describe, it } from 'vitest';
import provider from './provider.js';

// Invented, like the host. The magnet link leads nowhere.
const film = {
  id: 'paper-lighthouse',
  title: 'The Paper Lighthouse',
  year: 2021,
  magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
};
const query = { category: 'movie', title: 'paper' } as const;
const films = (body: string) => [{ path: '/films', query: { title: 'paper' }, body }];

describeProviderConformance({ describe, it }, provider, {
  search: { query, routes: films(JSON.stringify([film])) },
  empty: { query, routes: films('[]') },
  malformed: { query, routes: films('<html>') },
  resolve: { routes: [{ path: `/films/${film.id}`, body: JSON.stringify(film) }] },
  health: { routes: [{ path: '/status', body: '{}' }] },
});
```

## Next

- [External providers](external-providers.md): set up a project, then build, release and install the plugin.
- [`tests/external-consumer`](../tests/external-consumer): pagination and torrent metadata, in a project of its own.
- [`providers/mock`](../providers/mock): configuration, series and games, and more tests.
