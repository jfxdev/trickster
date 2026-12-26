import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Validator } from '@seriousme/openapi-schema-validator';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { basic, createApiHarness } from '../support/api.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

interface Operation {
  readonly operationId: string;
  readonly parameters?: readonly { readonly name: string; readonly in: string }[];
  readonly requestBody?: { readonly content: unknown };
  readonly security?: readonly Readonly<Record<string, unknown>>[];
  readonly responses: Readonly<
    Record<string, { readonly description: string; readonly content?: unknown }>
  >;
}
interface Document {
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
  readonly components: { readonly schemas: Readonly<Record<string, unknown>> };
}

describe('/openapi.json', () => {
  it('is valid and describes every public route with its credential', async () => {
    const { get } = await start();
    const response = await get('/openapi.json', basic());
    expect(response.headers['content-type']).toContain('application/json');
    const document = response.json<Document>();
    await expect(
      new Validator().validate(response.json<Record<string, unknown>>()),
    ).resolves.toMatchObject({
      valid: true,
    });

    const described = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, { security }]) => [
        `${method.toUpperCase()} ${path}`,
        (security ?? []).flatMap((entry) => Object.keys(entry)),
      ]),
    );
    expect(Object.fromEntries(described)).toEqual({
      'GET /healthz': [],
      'GET /readyz': [],
      'GET /metrics': ['ApiKey', 'MetricsKey'],
      'GET /api/v1/providers': ['ApiKey'],
      'POST /api/v1/search': ['ApiKey'],
      'POST /api/v1/releases/{id}/resolve': ['ApiKey'],
      'GET /torznab/api': ['ApiKey', 'TorznabKey'],
      'GET /torznab/download': [],
      ...Object.fromEntries(
        [
          'GET /admin/v1/diagnostics/{id}',
          'POST /admin/v1/diagnostics/{id}',
          'GET /admin/v1/plugins',
          'GET /admin/v1/plugins/{id}',
          'GET /admin/v1/plugins/maintenance/preflight',
          'GET /admin/v1/plugins/maintenance/backup',
          'POST /admin/v1/plugins/maintenance/restore',
          'POST /admin/v1/plugins/maintenance/migrate',
          'POST /admin/v1/plugin-previews',
          'POST /admin/v1/plugin-previews/upload',
          'POST /admin/v1/plugin-installations',
          'POST /admin/v1/plugin-installations/upload',
          'POST /admin/v1/plugins/{id}/enable',
          'POST /admin/v1/plugins/{id}/disable',
          'POST /admin/v1/plugins/{id}/update',
          'POST /admin/v1/plugins/{id}/rollback',
          'DELETE /admin/v1/plugins/{id}',
          'DELETE /admin/v1/plugins/{id}/versions/{version}',
        ].map((route) => [route, ['OperatorPassword']]),
      ),
    });
  });

  it('describes metadata as an open map, and every response in words', async () => {
    const { get } = await start();
    const { components, paths } = (await get('/openapi.json', basic())).json<Document>();
    expect(components.schemas['Metadata']).toMatchObject({
      properties: { attributes: { type: 'object', additionalProperties: {} } },
    });
    for (const methods of Object.values(paths)) {
      for (const { responses, operationId } of Object.values(methods)) {
        expect(operationId).not.toBe('');
        for (const { description } of Object.values(responses)) {
          expect(description).not.toMatch(/^(Default Response)?$/);
        }
      }
    }
  });

  it('contains no credential, address or path of this installation', async () => {
    const { get } = await start();
    const { body } = await get('/openapi.json', basic());
    for (const secret of [API_KEY, PASSWORD, 'trickstarr.example', '/tmp', 'yaml']) {
      expect(body).not.toContain(secret);
    }
  });
});

describe('the description of administration', () => {
  it('demands the header against other sites for every change, and archives for uploads', async () => {
    const { get } = await start();
    const { paths } = (await get('/openapi.json', basic())).json<Document>();
    const backup = paths['/admin/v1/plugins/maintenance/backup']?.['get']?.responses;
    expect(backup?.['200']?.content).toEqual({
      'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
    });
    expect(backup?.['422']?.content).toMatchObject({
      'application/json': expect.anything() as unknown,
    });
    for (const [path, methods] of Object.entries(paths)) {
      if (!path.startsWith('/admin')) continue;
      for (const [method, { parameters = [], requestBody }] of Object.entries(methods)) {
        const headers = parameters.filter((parameter) => parameter.in === 'header');
        expect(headers, `${method} ${path}`).toEqual(
          method === 'get'
            ? []
            : [expect.objectContaining({ name: 'x-trickstarr-csrf', required: true })],
        );
        const media = path.endsWith('/upload')
          ? 'application/gzip'
          : path.endsWith('/maintenance/restore')
            ? 'application/octet-stream'
            : undefined;
        if (media !== undefined) {
          expect(requestBody?.content).toEqual({
            [media]: {
              schema: expect.objectContaining({ type: 'string', format: 'binary' }) as unknown,
            },
          });
        }
      }
    }
  });

  it('has error codes of its own, and never calls a publisher verified', async () => {
    const { get } = await start();
    const { schemas } = (await get('/openapi.json', basic())).json<Document>().components;
    expect(JSON.stringify(schemas['AdminErrorResponse'])).toContain('DIGEST_MISMATCH');
    expect(JSON.stringify(schemas['ErrorResponse'])).not.toMatch(/DIGEST_MISMATCH|TLS_REQUIRED/);
    expect(schemas['PluginPublisher']).toMatchObject({
      properties: { identity: { enum: ['unverified'] } },
    });
  });
});

describe('a route that nobody has described', () => {
  it('stays out of the document', async () => {
    const { get } = await start({
      routes: (api, _options, done) => {
        api.get('/internal', () => ({}));
        done();
      },
    });
    expect((await get('/api/internal')).statusCode).toBe(200);
    expect((await get('/openapi.json', basic())).body).not.toContain('internal"');
  });
});

describe('/docs', () => {
  it('serves a page that loads nothing from elsewhere', async () => {
    const { get } = await start();
    const page = await get('/docs', basic());
    expect(page.statusCode).toBe(200);
    const policy = String(page.headers['content-security-policy']);
    expect(policy).toContain("default-src 'none'; script-src 'self'");
    expect(policy).not.toMatch(/https?:|unsafe-eval|script-src[^;]*unsafe-inline/);

    const assets = [...page.body.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, url = '']) => url);
    expect(assets.length).toBeGreaterThan(4);
    for (const url of assets) {
      expect(url).toMatch(/^\/docs\//);
      expect((await get(url, basic())).statusCode).toBe(200);
      expect((await get(url, {})).statusCode).toBe(401);
    }
  });

  it('neither stores credentials nor asks a validator on the Internet', async () => {
    const { get } = await start();
    const { body } = await get('/docs/static/swagger-initializer.js', basic());
    expect(body).toContain('"persistAuthorization":false');
    expect(body).toContain('"validatorUrl":null');
    for (const secret of [API_KEY, PASSWORD, 'preauthorize']) expect(body).not.toContain(secret);
  });

  it('names the version of Swagger UI whose notices are shipped', () => {
    const { resolve } = createRequire(new URL('../../src/api/docs.ts', import.meta.url));
    const contained = JSON.parse(
      readFileSync(new URL('package.json', `file://${resolve('@fastify/swagger-ui')}`), 'utf8'),
    ) as { devDependencies: Record<string, string> };
    const licensing = readFileSync(
      new URL('../../../../docs/licensing.md', import.meta.url),
      'utf8',
    );
    expect(licensing).toContain(
      `Swagger UI ${contained.devDependencies['swagger-ui-dist'] ?? 'of no version'} (`,
    );
  });
});
