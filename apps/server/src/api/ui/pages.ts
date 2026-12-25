import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import type { StaticAsset, StaticAssets } from '../../application/ports.js';
import { sendProblem } from '../errors.js';

/** Nothing but files of this server. The page contains no inline script or style. */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  'trusted-types vue',
].join('; ');

const BASE = '<base href="./" />';

function sendAsset(request: FastifyRequest, reply: FastifyReply, asset: StaticAsset): FastifyReply {
  const { body, gzip, contentType, immutable } = asset;
  reply
    .header('content-security-policy', PAGE_POLICY)
    .header('cross-origin-opener-policy', 'same-origin')
    .header('cross-origin-resource-policy', 'same-origin')
    .type(contentType);
  if (immutable) reply.header('cache-control', 'public, max-age=31536000, immutable');
  if (gzip === undefined) return reply.send(body);
  reply.header('vary', 'accept-encoding');
  // Clients that refuse gzip explicitly (`gzip;q=0`) are too rare to parse the header for.
  if (!/\bgzip\b(?!;q=0(\.0*)?(,|$))/.test(request.headers['accept-encoding'] ?? '')) {
    return reply.send(body);
  }
  return reply.header('content-encoding', 'gzip').send(gzip);
}

/**
 * Serves the compiled application, mounted at `/ui`. The files are public, because they contain no data.
 *
 * Every other path below `/ui` that does not look like a file gets the page, whose router knows what to show.
 * Paths elsewhere never do: this is the only place with such a rule, and `/ui/api` answers for itself.
 */
export function createUiPages(assets: StaticAssets): FastifyPluginCallback {
  const page = assets.find('index.html');
  if (page === undefined) throw new Error('The web UI has no index.html');
  const html = page.body.toString('utf8');
  if (!html.includes(BASE)) throw new Error('The page of the web UI has no base address');

  return (ui, _options, done) => {
    const schema = { hide: true };
    ui.get('/*', { schema }, (request: FastifyRequest<{ Params: { '*': string } }>, reply) => {
      const path = request.params['*'];
      const asset = path === 'index.html' ? undefined : assets.find(path);
      if (asset !== undefined) return sendAsset(request, reply, asset);
      if (path !== 'index.html' && /\.[^/]*$/.test(path)) {
        return sendProblem(reply, { status: 404, code: 'NOT_FOUND', message: 'No such resource' });
      }
      // Relative, so that it is right behind a proxy that adds a path, without any configuration.
      const depth = (request.url.split('?', 1)[0] ?? '').split('/').length - 3;
      const body = Buffer.from(
        html.replace(BASE, `<base href="${depth > 0 ? '../'.repeat(depth) : './'}" />`),
      );
      return sendAsset(request, reply, {
        body,
        contentType: page.contentType,
        immutable: false,
      });
    });
    done();
  };
}
