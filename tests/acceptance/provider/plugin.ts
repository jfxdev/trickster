// The synthetic provider of the container acceptance. Written only against the packed SDK, outside the workspace.
// Its source is tests/acceptance/source.mjs. What a search asks for decides how the source behaves:
//   "paper …"        releases             "via <name> …"  asks <name>.source.example instead
//   "page <path> …"  renders that page    "stuck …"       never returns, and ignores cancellation
import {
  artifactSchema,
  assertActive,
  defineProvider,
  ProviderError,
  providerManifestSchema,
  searchPageSchema,
  type ProviderContext,
  type SearchQuery,
} from '@trickstarr/sdk';
import manifest from './manifest.json' with { type: 'json' };

// Shows in the log of the container that code of this plugin has run. Plugins should not do this.
console.log(`acceptance-plugin-code-ran ${manifest.id}@${manifest.version}`);

const [HOST = ''] = manifest.allowedHosts;
const REF = new RegExp(`^${manifest.id}:([a-z0-9-]{1,80})$`);

interface Item {
  readonly slug: string;
  readonly title: string;
  readonly year: number;
  readonly hash: string | null;
}
interface Listing {
  readonly items: readonly Item[];
  readonly next?: number;
}
type Config = { transport?: 'http' | 'browser' };

function parse<T>(text: string, isExpected: (value: T) => boolean): T {
  try {
    const value = JSON.parse(text) as T;
    if (isExpected(value)) return value;
  } catch {
    // Reported below.
  }
  throw new ProviderError('PARSE_FAILED', 'The source has changed');
}

const isEpisode = ({ slug }: Item) => slug.startsWith('episode-');
const describe = (item: Item) => ({
  category: isEpisode(item) ? ('series' as const) : ('movie' as const),
  metadata: {
    name: item.title,
    description: null,
    bio: null,
    releaseDate: null,
    attributes: {
      year: item.year,
      quality: '1080p',
      ...(isEpisode(item) && { season: 1, episode: Number(item.slug.split('-')[1]) + 1 }),
    },
  },
  infoHash: item.hash,
});

async function get({ scraper }: ProviderContext<Config>, path: string, query = {}, host = HOST) {
  const { status, body } = await scraper.fetch({ host, path, query });
  if (status === 404) throw new ProviderError('NOT_FOUND', 'The source does not know it');
  if (status !== 200) throw new ProviderError('UNAVAILABLE', 'The source did not answer');
  return body;
}

/** The page builds its list with a script, so there is nothing in it without a browser. */
async function list(
  context: ProviderContext<Config>,
  { title, category, pageSize }: SearchQuery,
  page: string,
): Promise<string> {
  const [first, second = ''] = title.split(' ');
  const query = { q: title, page, size: String(pageSize), kind: category };
  const host = first === 'via' ? `${second}.source.example` : HOST;
  if (context.config.transport !== 'browser') {
    return new TextDecoder().decode(await get(context, '/search', query, host));
  }
  const { status, html } = await context.scraper.render({
    host,
    path: first === 'page' ? `/${second}` : '/browse',
    query,
    waitForSelector: '#done',
  });
  if (status !== 200) throw new ProviderError('UNAVAILABLE', 'The source did not answer');
  const found = /<pre id="done">([^<]*)<\/pre>/.exec(html)?.[1];
  if (found === undefined) throw new ProviderError('PARSE_FAILED', 'The source has changed');
  return found;
}

export default defineProvider<Config>({
  manifest: providerManifestSchema.parse(manifest),

  async search(query, context) {
    assertActive(context);
    if (query.category === 'game') {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', 'The source has no games');
    }
    if (query.title.startsWith('stuck')) return new Promise(() => undefined);
    const page = query.cursor ?? '1';
    if (!/^[1-9]\d{0,3}$/.test(page)) {
      throw new ProviderError('INVALID_CURSOR', 'Not a cursor of this source');
    }
    const { items, next } = parse<Listing>(await list(context, query, page), (value) =>
      Array.isArray(value.items),
    );
    return searchPageSchema.parse({
      items: items.map((item) => ({
        ...describe(item),
        ref: `${manifest.id}:${item.slug}`,
        sizeBytes: null,
        seeders: null,
      })),
      ...(next !== undefined && { nextCursor: String(next) }),
    });
  },

  async resolve(ref, context) {
    assertActive(context);
    const slug = REF.exec(ref)?.[1];
    if (slug === undefined) throw new ProviderError('INVALID_REFERENCE', 'Unknown reference');
    const text = new TextDecoder().decode(await get(context, `/items/${slug}.json`));
    const item = parse<Item & { magnet?: string }>(text, (value) => value.slug === slug);
    const common = { ...describe(item), expiresAt: null };
    if (item.magnet !== undefined) {
      return artifactSchema.parse({ ...common, type: 'magnet', uri: item.magnet });
    }
    const bytes = await get(context, `/items/${slug}.torrent`);
    return artifactSchema.parse({ ...common, type: 'torrent', bytes });
  },

  health(context) {
    assertActive(context);
    return Promise.resolve({ status: 'healthy' as const, checkedAt: context.clock.now() });
  },
});
