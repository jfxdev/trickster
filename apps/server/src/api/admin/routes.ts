import { providerIdSchema } from '@trickstarr/sdk';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  FastifySchema,
} from 'fastify';
import { MAX_ARCHIVE_BYTES } from '../../application/plugins/acquisition/limits.js';
import type { PluginManagementStatus } from '../../application/plugins/plugin-manager.js';
import { MAX_VERSION_LENGTH } from '../../application/plugins/inspect-package.js';
import { PluginManagementError } from '../../domain/managed-plugin.js';
import { PluginAcquisitionError } from '../../domain/plugin-acquisition.js';
import { clientSignal, CSRF_HEADER, isRead } from '../access.js';
import { sendProblem, type Problem } from '../errors.js';
import { jsonSchemaOf, ref } from '../schema.js';
import {
  pluginPreflightSchema,
  uploadInstallationQuerySchema,
  uploadPreviewQuerySchema,
  type PluginInstallationRequestDto,
  type PluginPreflightDto,
  type PluginPreviewRequestDto,
  type PluginRollbackRequestDto,
  type PluginsResponseDto,
  type PluginUpdateRequestDto,
  type UploadInstallationQueryDto,
  type UploadPreviewQueryDto,
} from './dto.js';
import { adminProblem, DECLARATIVE, NOT_MANAGED } from './errors.js';
import { toInstallation, toPlugin, toPlugins, toPreview, UNMANAGED_PLUGINS } from './mapping.js';
import type { AdminServices } from './services.js';

export interface AdminRouteOptions {
  /** Who is let in here. Only for the log. */
  readonly access: 'password' | 'session';
  /** Describes the header that `requireCsrfHeader` demands. Sessions have a token of their own. */
  readonly csrfHeader: boolean;
}

type Managed = NonNullable<AdminServices['managed']>;
type PluginRequest = FastifyRequest<{ Params: { id: string } }>;
type VersionRequest = FastifyRequest<{ Params: { id: string; version: string } }>;

const ARCHIVE = 'application/gzip';
const BACKUP = 'application/octet-stream';
const RECOVERY_UNAVAILABLE: Problem = {
  status: 409,
  code: 'PLUGIN_MAINTENANCE_UNAVAILABLE',
  message: 'Recovery operations need an open plugin store in safe mode',
};
const BINARY_BACKUP = { type: 'string', format: 'binary' } as const;

const DESCRIPTIONS = {
  400: 'The request does not match its schema, or does not name one exact package',
  401: 'Not the operator. The API key is not accepted here',
  403: 'Without TLS (`TLS_REQUIRED`), or a change without the header against other sites (`FORBIDDEN`)',
  404: 'No such plugin or version, or the source has no such package',
  409: 'It contradicts what is installed, or the configured plugin mode disallows it',
  413: 'The request, the archive or something in it is too large',
  415: 'Not the expected type of content',
  422: 'The content is not the approved one, or cannot be used by this service',
  429: 'Too many requests or failed attempts. See `Retry-After`',
  500: 'The service failed',
  502: 'The source failed, refused the request or led to a place that is not allowed',
  503:
    'Too busy, stopping, or the plugin store cannot be used. After `STORE_UNAVAILABLE`, read the state: the change ' +
    'may have been made',
  504: 'The source did not answer in time',
  507: 'The disk or the plugin store is full',
} as const;
type ErrorStatus = keyof typeof DESCRIPTIONS;

const errors = (...statuses: ErrorStatus[]) =>
  Object.fromEntries(
    ([401, 403, 429, 500, 503, ...statuses] as const).map((status) => [
      status,
      { description: DESCRIPTIONS[status], ...ref('AdminErrorResponse') },
    ]),
  );
const ACQUISITION_ERRORS = [400, 409, 413, 415, 422, 404, 502, 504] as const;
const CHANGE_ERRORS = [400, 404, 409, 422, 507] as const;

const param = (maxLength: number, description: string) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  description,
});
const ID = { id: param(40, '`id` of an installed plugin.') };
const VERSION = { version: param(MAX_VERSION_LENGTH, 'An installed version.') };
const paramsOf = (properties: Readonly<Record<string, unknown>>) => ({
  type: 'object',
  required: Object.keys(properties),
  properties,
});

/** What the log says about a change. Holds nothing a client can write freely. */
function auditTrail(admin: FastifyInstance, access: AdminRouteOptions['access']): void {
  admin.addHook('onResponse', async (request, reply) => {
    if (isRead(request)) return;
    const { id } = request.params as { readonly id?: unknown };
    const known = providerIdSchema.safeParse(id);
    request.log.info(
      {
        operation: request.routeOptions.schema?.operationId,
        access,
        ...(known.success ? { pluginId: known.data } : {}),
        statusCode: reply.statusCode,
      },
      'administrative operation',
    );
  });
}

/**
 * The bytes of an upload. Leaving early does not end the connection, so that the client still gets the answer; the
 * server's time limit for a request bounds what follows.
 */
async function* archiveOf({ raw, headers }: FastifyRequest): AsyncGenerator<Uint8Array> {
  if (Number(headers['content-length']) > MAX_ARCHIVE_BYTES) {
    throw new PluginAcquisitionError('TOO_LARGE', 'the archive is larger than is allowed');
  }
  try {
    yield* raw.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>;
  } finally {
    raw.resume();
  }
}

/**
 * Plugin administration. The caller has to let only operators in, and has to protect changes against requests from
 * other sites. Every rule about plugins is in the services; what is decided here is only how they are asked.
 */
export function createAdminRoutes(
  { managed, declarative, maintenance }: AdminServices,
  { access, csrfHeader }: AdminRouteOptions,
): FastifyPluginAsync {
  /** What all operations have in common. */
  const describe = (schema: FastifySchema, isChange = true): FastifySchema => ({
    ...schema,
    tags: ['Administration'],
    security: [{ OperatorPassword: [] }],
    ...(isChange && csrfHeader
      ? {
          headers: {
            type: 'object',
            required: [CSRF_HEADER],
            properties: {
              [CSRF_HEADER]: {
                type: 'string',
                enum: ['1'],
                description: 'Shows that no other site has caused the request.',
              },
            },
          },
        }
      : {}),
  });

  /** Runs an operation of the plugin store, if there is one. */
  const withStore = async <T>(
    reply: FastifyReply,
    work: (services: Managed) => Promise<T>,
  ): Promise<T | FastifyReply> =>
    managed === undefined
      ? sendProblem(reply, declarative === undefined ? NOT_MANAGED : DECLARATIVE)
      : work(managed);

  const change = (
    reply: FastifyReply,
    work: (plugins: Managed['plugins']) => Promise<PluginManagementStatus>,
  ): Promise<PluginsResponseDto | FastifyReply> =>
    withStore(reply, async ({ plugins }) => toPlugins(await work(plugins)));

  const STATE = {
    200: {
      description: 'The new state. `restartRequired` says whether something is left to do',
      ...ref('PluginsResponse'),
    },
  };
  const PREVIEW = {
    200: { description: 'What would be installed', ...ref('PluginPreview') },
    ...errors(...ACQUISITION_ERRORS),
  };
  const INSTALLATION = {
    200: { description: 'It is installed, and does not run yet', ...ref('PluginInstallation') },
    ...errors(...ACQUISITION_ERRORS, 507),
  };

  const readStore = managed ?? declarative;
  const reads = (admin: FastifyInstance): void => {
    admin.get(
      '/plugins',
      {
        schema: describe(
          {
            operationId: 'listPlugins',
            summary: 'List the installed plugins with their desired and active state',
            response: {
              200: { description: 'The state of all plugins', ...ref('PluginsResponse') },
              ...errors(),
            },
          },
          false,
        ),
      },
      async () => {
        if (readStore === undefined) return UNMANAGED_PLUGINS;
        const status = await readStore.plugins.status();
        return declarative === undefined
          ? toPlugins(status)
          : toPlugins(status, 'declarative', declarative.error);
      },
    );

    admin.get(
      '/plugins/:id',
      {
        schema: describe(
          {
            operationId: 'getPlugin',
            summary: 'Get one plugin with its versions, their origin and their integrity',
            params: paramsOf(ID),
            response: {
              200: { description: 'The plugin', ...ref('Plugin') },
              ...errors(400, 404, 409),
            },
          },
          false,
        ),
      },
      async (request: PluginRequest, reply) => {
        if (readStore === undefined) return sendProblem(reply, NOT_MANAGED);
        const status = await readStore.plugins.status();
        const plugin = status.plugins.find(({ id }) => id === request.params.id);
        if (plugin !== undefined) return toPlugin(plugin);
        throw new PluginManagementError('UNKNOWN_PLUGIN', 'the plugin is not installed');
      },
    );
  };

  const acquisitions = (admin: FastifyInstance): void => {
    admin.post<{ Body: PluginPreviewRequestDto }>(
      '/plugin-previews',
      {
        schema: describe({
          operationId: 'previewPlugin',
          summary: 'Preview a plugin from npm or GitHub',
          description:
            'Downloads and checks the archive, runs nothing and keeps nothing. Compare the digest with one that the ' +
            'author has published elsewhere: `integrity` only says that the source is consistent, and `publisher` ' +
            'that nobody has verified who is behind it. Takes up to two minutes.',
          body: ref('PluginPreviewRequest'),
          response: PREVIEW,
        }),
      },
      ({ body: { source, expectedDigest } }, reply) =>
        withStore(reply, async ({ acquisition }) =>
          toPreview(
            await acquisition.preview(source, {
              signal: clientSignal(reply),
              ...(expectedDigest === undefined ? {} : { expected: expectedDigest }),
            }),
          ),
        ),
    );

    admin.post<{ Body: PluginInstallationRequestDto }>(
      '/plugin-installations',
      {
        schema: describe({
          operationId: 'installPlugin',
          summary: 'Install a plugin from npm or GitHub that you have approved',
          description:
            'Downloads and checks the archive again, and stores it only if it is the approved one. **A plugin runs ' +
            'with all rights of the service and is not sandboxed.** A new one is disabled; a new version of an ' +
            'installed one does not replace the desired version. Once it is being stored, a client that disconnects ' +
            'does not stop it. Repeating it is safe.',
          body: ref('PluginInstallationRequest'),
          response: INSTALLATION,
        }),
      },
      ({ body: { source, approval } }, reply) =>
        withStore(reply, async ({ acquisition }) =>
          toInstallation(
            await acquisition.install(
              source,
              { trusted: approval.trusted, archive: approval.archiveDigest },
              { signal: clientSignal(reply) },
            ),
          ),
        ),
    );
  };

  const recovery = (admin: FastifyInstance): void => {
    admin.get(
      '/plugins/maintenance/preflight',
      {
        schema: describe(
          {
            operationId: 'preflightPlugins',
            summary: 'Verify compatibility for the next normal start without importing plugins',
            response: {
              200: {
                description: 'The schema versions checked for the next normal start',
                ...jsonSchemaOf(pluginPreflightSchema),
              },
              ...errors(409, 422),
            },
          },
          false,
        ),
      },
      async (_request, reply): Promise<PluginPreflightDto | FastifyReply> => {
        if (maintenance === undefined) return sendProblem(reply, RECOVERY_UNAVAILABLE);
        const lockfile = await maintenance.preflight();
        const { configVersion, backupVersion } = maintenance;
        return { configVersion, backupVersion, ...lockfile };
      },
    );

    admin.post(
      '/plugins/maintenance/migrate',
      {
        schema: describe({
          operationId: 'migratePluginLockfile',
          summary: 'Migrate the verified plugin lockfile to schema v2 in safe mode',
          response: {
            204: { description: 'The lockfile is current', type: 'null' },
            ...errors(409, 422, 507),
          },
        }),
      },
      async (_request, reply) => {
        if (maintenance?.migrate === undefined) return sendProblem(reply, RECOVERY_UNAVAILABLE);
        await maintenance.migrate();
        return reply.code(204).send();
      },
    );

    admin.get(
      '/plugins/maintenance/backup',
      {
        schema: describe(
          {
            operationId: 'downloadPluginBackup',
            summary: 'Download the verified plugin backup in safe mode',
            response: {
              200: {
                description: 'The versioned plugin backup',
                content: { [BACKUP]: { schema: BINARY_BACKUP } },
              },
              ...errors(409, 422, 507),
            },
          },
          false,
        ),
      },
      async (_request, reply) => {
        if (maintenance?.backup === undefined) return sendProblem(reply, RECOVERY_UNAVAILABLE);
        const signal = clientSignal(reply);
        const backup = await maintenance.backup();
        if (signal.aborted) {
          backup.close();
          return reply;
        }
        reply.raw.once('close', backup.close);
        return reply
          .type(BACKUP)
          .header('content-disposition', 'attachment; filename="trickstarr-plugins.backup"')
          .header('content-length', backup.size)
          .send(backup.bytes);
      },
    );
  };

  const restore = (admin: FastifyInstance): void => {
    admin.removeAllContentTypeParsers();
    admin.addContentTypeParser(BACKUP, (_request, _payload, done) => {
      done(null, '');
    });

    admin.post(
      '/plugins/maintenance/restore',
      {
        config: { slowBody: true },
        schema: describe({
          operationId: 'restorePluginBackup',
          summary: 'Replace plugin state from a trusted backup in safe mode',
          consumes: [BACKUP],
          querystring: {
            type: 'object',
            required: ['trusted'],
            properties: { trusted: { type: 'string', enum: ['true'] } },
          },
          body: BINARY_BACKUP,
          response: {
            204: {
              description: 'The state was restored. Start normally to load plugins.',
              type: 'null',
            },
            ...errors(400, 409, 413, 415, 422, 507),
          },
        }),
      },
      async (request, reply) => {
        if (maintenance?.restore === undefined) return sendProblem(reply, RECOVERY_UNAVAILABLE);
        const { raw } = request;
        if (request.headers['content-type'] !== BACKUP) {
          return sendProblem(reply, {
            status: 415,
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Send the Trickstarr backup as application/octet-stream',
          });
        }
        try {
          await maintenance.restore(
            raw.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>,
            clientSignal(reply),
          );
        } finally {
          raw.resume();
        }
        return reply.code(204).send();
      },
    );
  };

  /** In a scope of their own, which takes nothing but archives. */
  const uploads = (admin: FastifyInstance): void => {
    admin.removeAllContentTypeParsers();
    // Leaves the body where it is. The handler reads it piece by piece, once it has a place to go.
    admin.addContentTypeParser(ARCHIVE, (_request, _payload, done) => {
      done(null, '');
    });
    const body = {
      type: 'string',
      format: 'binary',
      description: `A \`.tgz\` file of at most ${String(MAX_ARCHIVE_BYTES / 1024 / 1024)} MiB, as it is.`,
    };
    const config = { slowBody: true };

    admin.post<{ Querystring: UploadPreviewQueryDto }>(
      '/plugin-previews/upload',
      {
        config,
        schema: describe({
          operationId: 'previewUploadedPlugin',
          summary: 'Preview a plugin that you upload',
          description: 'As with a source, but only you vouch for the file. Nothing of it is kept.',
          consumes: [ARCHIVE],
          querystring: jsonSchemaOf(uploadPreviewQuerySchema),
          body,
          response: PREVIEW,
        }),
      },
      (request, reply) =>
        withStore(reply, async ({ acquisition }) => {
          const { expectedDigest } = request.query;
          return toPreview(
            await acquisition.preview(
              { type: 'local', content: archiveOf(request) },
              {
                signal: clientSignal(reply),
                ...(expectedDigest === undefined ? {} : { expected: expectedDigest }),
              },
            ),
          );
        }),
    );

    admin.post<{ Querystring: UploadInstallationQueryDto }>(
      '/plugin-installations/upload',
      {
        config,
        schema: describe({
          operationId: 'installUploadedPlugin',
          summary: 'Install a plugin that you upload and have approved',
          description:
            'Send the file again. It is stored only if it is the approved one. Otherwise as with a source.',
          consumes: [ARCHIVE],
          querystring: jsonSchemaOf(uploadInstallationQuerySchema),
          body,
          response: INSTALLATION,
        }),
      },
      (request, reply) =>
        withStore(reply, async ({ acquisition }) =>
          toInstallation(
            await acquisition.install(
              { type: 'local', content: archiveOf(request) },
              // The schema admits no other value than `true`.
              { trusted: true, archive: request.query.archiveDigest },
              { signal: clientSignal(reply) },
            ),
          ),
        ),
    );
  };

  const changes = (admin: FastifyInstance): void => {
    admin.post(
      '/plugins/:id/enable',
      {
        schema: describe({
          operationId: 'enablePlugin',
          summary: 'Let the desired version run after the next start',
          params: paramsOf(ID),
          response: { ...STATE, ...errors(...CHANGE_ERRORS) },
        }),
      },
      (request: PluginRequest, reply) =>
        change(reply, (plugins) => plugins.enable(request.params.id)),
    );

    admin.post(
      '/plugins/:id/disable',
      {
        schema: describe({
          operationId: 'disablePlugin',
          summary: 'Take a plugin out of service',
          description:
            'It gets no new calls from now on, and running ones have a few seconds to finish. Enabling it again takes ' +
            'effect only after a restart.',
          params: paramsOf(ID),
          response: { ...STATE, ...errors(...CHANGE_ERRORS) },
        }),
      },
      (request: PluginRequest, reply) =>
        change(reply, (plugins) => plugins.disable(request.params.id)),
    );

    admin.post(
      '/plugins/:id/update',
      {
        schema: describe({
          operationId: 'updatePlugin',
          summary: 'Choose the version that runs after the next start',
          description:
            'Any installed version, newer or older. The files are checked against the approved digests again. The ' +
            'running version goes on until the restart, and is the one to roll back to. Nothing is ever updated ' +
            'without this request.',
          params: paramsOf(ID),
          body: ref('PluginUpdateRequest'),
          response: { ...STATE, ...errors(413, 415, ...CHANGE_ERRORS) },
        }),
      },
      (
        request: FastifyRequest<{ Params: { id: string }; Body: PluginUpdateRequestDto }>,
        reply,
      ) => {
        const { version, approval } = request.body;
        const { trusted, manifestSha256, artifactSha256 } = approval;
        return change(reply, (plugins) =>
          plugins.selectVersion(request.params.id, version, {
            trusted,
            expected: { manifestSha256, artifactSha256 },
          }),
        );
      },
    );

    admin.post(
      '/plugins/:id/rollback',
      {
        schema: describe({
          operationId: 'rollBackPlugin',
          summary: 'Go back to the previous version after the next start',
          description:
            'The request names `previousVersion`, so that sending it twice does not go back and forth.',
          params: paramsOf(ID),
          body: ref('PluginRollbackRequest'),
          response: { ...STATE, ...errors(413, 415, ...CHANGE_ERRORS) },
        }),
      },
      (
        request: FastifyRequest<{ Params: { id: string }; Body: PluginRollbackRequestDto }>,
        reply,
      ) => change(reply, (plugins) => plugins.rollback(request.params.id, request.body.version)),
    );

    admin.delete(
      '/plugins/:id',
      {
        schema: describe({
          operationId: 'removePlugin',
          summary: 'Remove a plugin with all its versions',
          description:
            'It gets no new calls from now on. The files of a version that is loaded stay until the restart.',
          params: paramsOf(ID),
          response: { ...STATE, ...errors(...CHANGE_ERRORS) },
        }),
      },
      (request: PluginRequest, reply) =>
        change(reply, (plugins) => plugins.remove(request.params.id)),
    );

    admin.delete(
      '/plugins/:id/versions/:version',
      {
        schema: describe({
          operationId: 'removePluginVersion',
          summary: 'Remove one version',
          description: 'Only one that is neither desired, previous nor loaded.',
          params: paramsOf({ ...ID, ...VERSION }),
          response: { ...STATE, ...errors(...CHANGE_ERRORS) },
        }),
      },
      (request: VersionRequest, reply) =>
        change(reply, (plugins) =>
          plugins.removeVersion(request.params.id, request.params.version),
        ),
    );
  };

  return async (admin) => {
    auditTrail(admin, access);
    admin.setErrorHandler((error, _request, reply) => {
      const problem = adminProblem(error);
      // Everything else is up to the handler around this one.
      if (problem === undefined) throw error;
      return sendProblem(reply, problem);
    });
    reads(admin);
    recovery(admin);
    acquisitions(admin);
    changes(admin);
    await admin.register((scope, _options, done) => {
      restore(scope);
      done();
    });
    await admin.register((scope, _options, done) => {
      uploads(scope);
      done();
    });
  };
}
