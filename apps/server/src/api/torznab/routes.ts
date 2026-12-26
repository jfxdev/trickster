import { CATEGORIES, type Category, type Clock } from '@trickstarr/sdk';
import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from 'fastify';
import type { FeedSettings } from '../../application/search/feed.js';
import { MAX_REFERENCE_LENGTH } from '../../application/resolution/reference.js';
import { checkApiKey, clientSignal, type CredentialVerifier } from '../access.js';
import { INTERNAL_PROBLEM, problemOf, requestProblem, resolutionProblem } from '../errors.js';
import type { ApiLimits, ApiServices } from '../services.js';
import { writeCaps, writeFeed } from './documents.js';
import { failed, sendTorznabError, sendTorznabProblem, TorznabError } from './errors.js';
import { torrentFileName } from './file-name.js';
import { readRequest, type TorznabParameters } from './request.js';
import { readWindow } from './window.js';

const XML = 'application/xml; charset=utf-8';
const RSS = 'application/rss+xml; charset=utf-8';
const TORRENT = 'application/x-bittorrent';

type Check = (request: FastifyRequest) => 'valid' | 'wrong' | 'missing';

export interface TorznabOptions {
  readonly services: ApiServices;
  readonly limits: ApiLimits;
  /** What to search for when a client asks for what is new. */
  readonly newest: FeedSettings;
  readonly clock: Clock;
  readonly apiKey: CredentialVerifier;
  /** Absent if it is not known where clients reach the service. Then there can be no links. */
  readonly publicUrl: string | undefined;
  readonly authenticate: (check: Check, message: string) => onRequestAsyncHookHandler;
  readonly admit: onRequestAsyncHookHandler;
}

const parametersOf = ({ query }: FastifyRequest) => query as Readonly<Record<string, unknown>>;

const xml = (description: string, type = 'application/xml') => ({
  description,
  content: { [type]: { schema: { type: 'string' } } },
});
const errors = {
  400: xml('A parameter is missing, wrong or not supported'),
  401: xml('No valid API key or signature'),
  429: xml('Too many requests or failed attempts'),
  500: xml('The service failed'),
  503: xml('Too busy, or no source could answer'),
  504: xml('The sources did not answer in time'),
};
const text = (description: string) => ({ type: 'string', description });

/** Mounted below `/torznab`. */
export function createTorznabRoutes(options: TorznabOptions): FastifyPluginCallback {
  const { services, limits, newest, clock, apiKey, publicUrl, authenticate, admit } = options;
  const { providers, resolution, links } = services;

  const supported = (): readonly Category[] => {
    const ready = providers().filter(({ lifecycle }) => lifecycle === 'ready');
    return CATEGORIES.filter((category) =>
      ready.some(({ manifest }) => manifest.categories.includes(category)),
    );
  };

  const answer = async (request: FastifyRequest, reply: FastifyReply) => {
    // The schema of the route has made sure that these are texts.
    const parameters = parametersOf(request) as TorznabParameters;
    const wanted = readRequest(parameters, supported(), newest);
    if (wanted.type === 'caps') return reply.type(XML).send(writeCaps(supported()));
    if (publicUrl === undefined) {
      throw failed(503, 'TRICKSTARR_PUBLIC_URL is not set, so no links can be made');
    }
    const { feed } = wanted;
    const window = await readWindow(feed, services, limits, clientSignal(reply));
    const linkTo = (id: string) =>
      `${publicUrl}/torznab/download?release=${encodeURIComponent(id)}&signature=${links.of(id)}`;
    const { offset } = feed;
    return reply.type(RSS).send(writeFeed(window, { publicUrl, offset, now: clock.now(), linkTo }));
  };

  const download = async (request: FastifyRequest, reply: FastifyReply) => {
    // Has been compared with its signature.
    const { release } = parametersOf(request) as { readonly release: string };
    const outcome = await resolution.resolve(release, { signal: clientSignal(reply) });
    if (!outcome.ok) {
      return sendTorznabProblem(reply, resolutionProblem(outcome.error, outcome.provider));
    }
    const { artifact } = outcome.value;
    // Written by this application from checked parts: ASCII without spaces or line breaks.
    if (artifact.type === 'magnet') return reply.code(302).header('location', artifact.uri).send();
    return reply
      .type(TORRENT)
      .header(
        'content-disposition',
        `attachment; filename="${torrentFileName(artifact.metadata.name)}"`,
      )
      .send(Buffer.from(artifact.bytes));
  };

  return (torznab, _options, done) => {
    torznab.setErrorHandler((error: Error, request, reply) => {
      if (error instanceof TorznabError) return sendTorznabError(reply, error);
      const problem = problemOf(error) ?? requestProblem(error);
      if (problem !== undefined) return sendTorznabProblem(reply, problem);
      request.log.error({ errorName: error.name }, 'request failed');
      return sendTorznabProblem(reply, INTERNAL_PROBLEM);
    });

    torznab.route({
      method: 'GET',
      url: '/api',
      exposeHeadRoute: false,
      onRequest: [
        authenticate((request) => {
          const { 'x-api-key': header } = request.headers;
          return checkApiKey(apiKey, header ?? parametersOf(request)['apikey']);
        }, 'A valid API key is required'),
        admit,
      ],
      schema: {
        operationId: 'torznab',
        tags: ['Torznab'],
        summary: 'Torznab: capabilities and searches',
        description:
          'For clients that speak Torznab. `t` is `caps`, `search`, `tvsearch` or `movie`. Errors are XML with ' +
          'the codes of Newznab. Send the key as a header where the client can: addresses end up in the logs of ' +
          'proxies.',
        security: [{ ApiKey: [] }, { TorznabKey: [] }],
        querystring: {
          type: 'object',
          properties: {
            t: { ...text('Function'), examples: ['caps', 'search', 'tvsearch', 'movie'] },
            q: text('Title. Without it, the feed has what the titles in `torznab.feed` find'),
            cat: text('Category numbers from `caps`, separated by commas'),
            season: text('`tvsearch` only'),
            ep: text('`tvsearch` only'),
            year: text('`tvsearch` and `movie` only'),
            offset: text('Results to leave out. Beyond the limit for results the feed is empty'),
            limit: text('At most 100, which is also the default'),
            o: text('Only `xml`'),
          },
          // Unknown parameters are ignored, but no parameter may be given twice.
          additionalProperties: { type: 'string' },
        },
        response: {
          200: {
            description: 'Capabilities or an RSS feed',
            content: {
              'application/xml': { schema: { type: 'string' } },
              'application/rss+xml': { schema: { type: 'string' } },
            },
          },
          ...errors,
        },
      },
      handler: answer,
    });

    torznab.route({
      method: 'GET',
      url: '/download',
      exposeHeadRoute: false,
      onRequest: [
        authenticate((request) => {
          const { release, signature } = parametersOf(request);
          if (release === undefined || signature === undefined) return 'missing';
          return typeof release === 'string' &&
            typeof signature === 'string' &&
            release.length <= MAX_REFERENCE_LENGTH &&
            links.matches(release, signature)
            ? 'valid'
            : 'wrong';
        }, 'A valid signature is required'),
        admit,
      ],
      schema: {
        operationId: 'torznabDownload',
        tags: ['Torznab'],
        summary: 'Torznab: resolve a link of the feed',
        description:
          'Links in the feed lead here. The signature replaces the API key for this one release until the link ' +
          'expires. Redirects to a magnet link or returns torrent metadata, never the content itself.',
        security: [],
        querystring: {
          type: 'object',
          required: ['release', 'signature'],
          properties: { release: { type: 'string' }, signature: { type: 'string' } },
        },
        response: {
          200: {
            description: 'Torrent metadata',
            content: { [TORRENT]: { schema: { type: 'string', format: 'binary' } } },
          },
          302: { description: '`Location` is a magnet link', type: 'null' },
          ...errors,
          404: xml('The source no longer has the release'),
          410: xml('The link has expired, or its provider was removed or replaced'),
          502: xml('The provider or its source failed, or returned an artifact that was refused'),
        },
      },
      handler: download,
    });
    done();
  };
}
