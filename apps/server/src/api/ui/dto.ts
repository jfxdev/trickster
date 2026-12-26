import { z } from 'zod';
import { jsonSchemaOf } from '../schema.js';

// What only the web UI uses. It ships in the same image, so this is no public contract and stays out of the
// OpenAPI document. Searches, resolutions and providers have the DTOs of version 1 instead, and plugins those of
// administration.

const isoTime = z.iso.datetime();

const loginRequest = z.strictObject({ password: z.string().min(1).max(256) });
export type LoginRequestDto = z.output<typeof loginRequest>;

const sessionState = z.object({
  authenticated: z.boolean(),
  /** To be sent as `X-CSRF-Token` with everything that is not a plain read. */
  csrfToken: z.string().nullable(),
  expiresAt: isoTime.nullable(),
});
export type SessionStateDto = z.output<typeof sessionState>;

const serviceStatus = z.object({
  ready: z.boolean(),
  version: z.string(),
  sdkVersion: z.string(),
  startedAt: isoTime,
  safeMode: z.boolean(),
  pluginMode: z.enum(['manual', 'managed', 'declarative']),
});
export type ServiceStatusDto = z.output<typeof serviceStatus>;

export const UI_SCHEMAS = Object.freeze({
  loginRequest: jsonSchemaOf(loginRequest),
  sessionState: jsonSchemaOf(sessionState),
  serviceStatus: jsonSchemaOf(serviceStatus),
});
