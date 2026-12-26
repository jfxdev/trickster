import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { OPERATOR } from './access.js';

const DESCRIPTION = `Finds releases through providers that the operator has installed, and resolves them into magnet \
links or torrent metadata. Trickstarr never downloads the content itself.

## Credentials

There are two, and neither works in place of the other:

- The **API key** for everything below \`/api\`, as \`X-API-Key\`. Press *Authorize* to enter it for *Try it out*. It \
is kept until the page is closed and never stored.
- The same key for \`/metrics\`, which also takes it as a bearer token.
- The **operator password** for this documentation and for everything below \`/admin\`, as HTTP Basic with the name \
\`${OPERATOR}\`. It needs HTTPS, unless the operator has allowed plain HTTP for local use.

Too many wrong ones from one address lead to status 429 for a minute.

## Errors

Every error outside Torznab and administration has the body \`ErrorResponse\`. Decide by \`error.code\`; messages may change. Failures \
of a source never use the statuses 401, 403 or 429, which are only about the request itself. \`Retry-After\` says \
when to try again.

## Administration

Plugins run inside the service with all its rights and are not sandboxed, so installing one takes two steps: a \
preview, and an installation that repeats the digest of the archive. Three things are kept apart. **Integrity**: this is \
the file that its source has published. **Publisher**: who has made it, which is never verified. **Approval**: your \
decision to trust it. A digest that matches proves the first only.

Changes describe what is desired. \`restartRequired\` says when a restart is needed for them to take effect; the \
service never restarts itself. Every change needs the header \`X-Trickstarr-CSRF: 1\`. Errors have the body \
\`AdminErrorResponse\`, with codes of their own.

## Metadata

Unknown values are null or absent. \`attributes\` is a map of any JSON, and clients should tolerate keys and types \
they do not expect. All texts and URLs come from third parties and are untrusted.

## Torznab

OpenAPI describes parameters and errors, but not the XML. See \`docs/torznab.md\` of the repository.`;

/** Everything the page needs comes from this server. Styles are inline because Swagger UI sets them so. */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Collects the schemas of all routes that are registered after it. */
export async function describeRoutes(
  app: FastifyInstance,
  publicUrl: string | undefined,
): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Trickstarr', version: '1', description: DESCRIPTION },
      // Only the path, so that the page works at every address and shows none.
      servers: [{ url: publicUrl === undefined ? '/' : new URL(publicUrl).pathname }],
      tags: [
        { name: 'Discovery', description: 'Providers and searches' },
        { name: 'Resolution', description: 'From a release to its artifact' },
        {
          name: 'Administration',
          description: 'Plugin management and provider diagnostics. Operator password required',
        },
        { name: 'Torznab', description: 'For clients that speak Torznab' },
        {
          name: 'Service',
          description: 'State of this process. Only the metrics need a credential',
        },
      ],
      components: {
        securitySchemes: {
          ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
          TorznabKey: {
            type: 'apiKey',
            in: 'query',
            name: 'apikey',
            description: 'Torznab only, for clients that cannot send headers',
          },
          MetricsKey: {
            type: 'http',
            scheme: 'bearer',
            description: 'The API key, for `/metrics` only',
          },
          OperatorPassword: {
            type: 'http',
            scheme: 'basic',
            description: `Documentation and administration. The name is \`${OPERATOR}\``,
          },
        },
      },
    },
    // What nobody has described stays out of the public document.
    hideUntagged: true,
    refResolver: {
      buildLocalReference: (json, _baseUri, _fragment, index) =>
        typeof json['$id'] === 'string' ? json['$id'] : `schema-${String(index)}`,
    },
  });
}

/** Mount it where operator access is checked. */
export async function serveDocs(operator: FastifyInstance): Promise<void> {
  operator.get('/openapi.json', { schema: { hide: true } }, () => operator.swagger());
  await operator.register(swaggerUi, {
    routePrefix: '/docs',
    staticCSP: PAGE_POLICY,
    uiConfig: {
      // Credentials are gone once the page is closed.
      persistAuthorization: false,
      // Would send the document to a server on the Internet.
      validatorUrl: null,
      deepLinking: true,
    },
  });
}
