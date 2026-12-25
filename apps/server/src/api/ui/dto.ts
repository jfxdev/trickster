import { z } from 'zod';
import { jsonSchemaOf } from '../schema.js';

// What only the web UI uses. It ships in the same image, so this is no public contract and stays out of the
// OpenAPI document. Searches, resolutions and providers have the DTOs of version 1 instead.

const isoTime = z.iso.datetime();
const count = z.int().min(0);

const loginRequest = z.strictObject({ password: z.string().min(1).max(256) });
export type LoginRequestDto = z.output<typeof loginRequest>;

const sessionState = z.object({
  authenticated: z.boolean(),
  /** To be sent as `X-CSRF-Token` with everything that is not a plain read. */
  csrfToken: z.string().nullable(),
  expiresAt: isoTime.nullable(),
});
export type SessionStateDto = z.output<typeof sessionState>;

const pluginMode = z.enum(['manual', 'managed']);

const serviceStatus = z.object({
  ready: z.boolean(),
  version: z.string(),
  sdkVersion: z.string(),
  startedAt: isoTime,
  pluginMode,
});
export type ServiceStatusDto = z.output<typeof serviceStatus>;

const pluginSource = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local') }),
  z.object({
    type: z.literal('npm'),
    registry: z.string(),
    package: z.string(),
    version: z.string(),
    integrity: z.string(),
  }),
  z.object({
    type: z.literal('github'),
    repository: z.string(),
    tag: z.string(),
    asset: z.string(),
    assetSha256: z.string(),
  }),
]);

const pluginsResponse = z.object({
  /** `manual`: the configuration file lists the plugins, so there is nothing below. */
  mode: pluginMode,
  /** null: this process does not know what runs. */
  restartRequired: z.boolean().nullable(),
  plugins: z.array(
    z.object({
      id: z.string(),
      enabled: z.boolean(),
      desiredVersion: z.string(),
      previousVersion: z.string().nullable(),
      activeVersion: z.string().nullable(),
      pendingActivation: z.boolean().nullable(),
      versions: z.array(
        z.object({
          version: z.string(),
          sdk: z.string(),
          compatible: z.boolean(),
          source: pluginSource,
          manifestSha256: z.string(),
          artifactSha256: z.string(),
          sizeBytes: count,
          installedAt: isoTime,
        }),
      ),
    }),
  ),
  /** Removed from the store, but running until the next start. */
  removed: z.array(z.object({ id: z.string(), version: z.string() })),
});
export type PluginsResponseDto = z.output<typeof pluginsResponse>;

export const UI_SCHEMAS = Object.freeze({
  loginRequest: jsonSchemaOf(loginRequest),
  sessionState: jsonSchemaOf(sessionState),
  serviceStatus: jsonSchemaOf(serviceStatus),
  pluginsResponse: jsonSchemaOf(pluginsResponse),
});
