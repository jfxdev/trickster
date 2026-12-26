import { MAX_PAGE_SIZE, readAttributes, type Category, type Release } from '@trickstarr/sdk';
import type { RankedResult } from '../../application/search/result.js';
import { advertised, categoriesOf } from './categories.js';
import type { FeedWindow } from './window.js';
import { document, element, type Xml } from './xml.js';

const NAME = 'Trickstarr';
const TORRENT_TYPE = 'application/x-bittorrent';

/** Says what can be done now: a category only if an enabled provider has it, and no search by identifiers. */
export function writeCaps(supported: readonly Category[]): string {
  const mode = (name: string, categories: readonly Category[], supportedParams: string) => {
    const available = categories.some((category) => supported.includes(category)) ? 'yes' : 'no';
    return element(name, { available, supportedParams });
  };
  return document(
    element(
      'caps',
      {},
      element('server', { title: NAME }),
      element('limits', { max: MAX_PAGE_SIZE, default: MAX_PAGE_SIZE }),
      element(
        'searching',
        {},
        mode('search', supported, 'q'),
        mode('tv-search', ['series'], 'q,season,ep,year'),
        mode('movie-search', ['movie'], 'q,year'),
        mode('music-search', [], 'q'),
        mode('audio-search', [], 'q'),
        mode('book-search', [], 'q'),
      ),
      element(
        'categories',
        {},
        ...advertised(supported).map(({ id, name, subcategories = [] }) =>
          element(
            'category',
            { id, name },
            ...subcategories.map((sub) => element('subcat', { id: sub.id, name: sub.name })),
          ),
        ),
      ),
    ),
  );
}

type Values = readonly (readonly [string, string | number | undefined])[];

/** The attributes that Torznab clients know. The complete metadata is in the REST API only. */
function attributesOf({ release, identity }: RankedResult): Values {
  const { category, sizeBytes, seeders, metadata } = release;
  const known = readAttributes(category, metadata.attributes);
  const series = category === 'series' ? readAttributes('series', metadata.attributes) : {};
  return [
    ...categoriesOf(release).map((id) => ['category', id] as const),
    ['size', sizeBytes ?? undefined],
    ['seeders', seeders ?? undefined],
    ['season', series.season],
    ['episode', series.episode],
    ['year', known.year],
    // With and without letters, because clients differ in what they read.
    ['imdb', known.imdbId?.slice(2)],
    ['imdbid', known.imdbId],
    ['tmdbid', known.tmdbId],
    ...(known.languages ?? []).map((language) => ['language', language] as const),
    ...(known.genres ?? []).map((genre) => ['genre', genre] as const),
    // Clients take it for a fact and compare it, so what a source merely states does not belong here.
    ['infohash', identity.status === 'verified' ? identity.infoHash : undefined],
  ];
}

/** Known dates have no time of day. Clients refuse an entry without a date, so this is when it was served. */
const publishedAt = ({ metadata }: Release, now: number) =>
  new Date(metadata.releaseDate ?? now).toUTCString();

export interface FeedContext {
  readonly publicUrl: string;
  readonly offset: number;
  readonly now: number;
  /** Address that leads to the artifact, without the API key. */
  readonly linkTo: (releaseId: string) => string;
}

function writeItem(result: RankedResult, { linkTo, now }: FeedContext): Xml {
  const { guid, release } = result;
  const link = linkTo(release.id);
  return element(
    'item',
    {},
    element('title', {}, release.metadata.name),
    element('guid', { isPermaLink: 'false' }, guid),
    element('pubDate', {}, publishedAt(release, now)),
    release.sizeBytes === null ? undefined : element('size', {}, release.sizeBytes),
    release.metadata.description === null
      ? undefined
      : element('description', {}, release.metadata.description),
    element('link', {}, link),
    ...categoriesOf(release).map((id) => element('category', {}, id)),
    // RSS requires a length. 0 is what its authors recommend for an unknown one.
    element('enclosure', { url: link, length: release.sizeBytes ?? 0, type: TORRENT_TYPE }),
    ...attributesOf(result).flatMap(([name, value]) =>
      value === undefined ? [] : [element('torznab:attr', { name, value })],
    ),
  );
}

export function writeFeed({ items, total }: FeedWindow, context: FeedContext): string {
  const { publicUrl, offset } = context;
  return document(
    element(
      'rss',
      {
        version: '2.0',
        'xmlns:atom': 'http://www.w3.org/2005/Atom',
        'xmlns:newznab': 'http://www.newznab.com/DTD/2010/feeds/attributes/',
        'xmlns:torznab': 'http://torznab.com/schemas/2015/feed',
      },
      element(
        'channel',
        {},
        element('title', {}, NAME),
        element('description', {}, 'Releases from the providers of this Trickstarr server'),
        element('link', {}, `${publicUrl}/`),
        element('atom:link', {
          href: `${publicUrl}/torznab/api`,
          rel: 'self',
          type: 'application/rss+xml',
        }),
        total === undefined ? undefined : element('newznab:response', { offset, total }),
        ...items.map((item) => writeItem(item, context)),
      ),
    ),
  );
}
