import { readFileSync, statSync } from 'node:fs';
import { providerIdSchema } from '@trickster/sdk';
import { parse } from 'yaml';
import { z } from 'zod';
import {
  DEFAULT_LIMITS,
  LIMIT_CEILINGS,
  MAY_BE_ZERO,
  type NetworkLimits,
} from '../application/network/limits.js';
import type { ProviderSettings } from '../application/provider-registry.js';
import { AppError } from '../domain/errors.js';
import type { PluginSource } from '../domain/plugin.js';

const MAX_CONFIG_BYTES = 256 * 1024;

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const hostSchema = z.string().min(1).max(253);
const portSchema = z.int().min(0).max(65_535);
const levelSchema = z.enum(LOG_LEVELS);

const RATES: ReadonlySet<string> = new Set(['requestsPerSecond', 'globalRequestsPerSecond']);

// Every limit may be changed, but never beyond its ceiling.
const scraperSchema = z
  .strictObject(
    Object.fromEntries(
      (Object.keys(DEFAULT_LIMITS) as (keyof NetworkLimits)[]).map((name) => {
        const value = RATES.has(name)
          ? z.number().min(0.01)
          : z.int().min(MAY_BE_ZERO.has(name) ? 0 : 1);
        return [name, value.max(LIMIT_CEILINGS[name]).optional()];
      }),
    ) as Record<keyof NetworkLimits, z.ZodOptional<z.ZodNumber>>,
  )
  .default({});

const directorySchema = z.string().min(1).max(4096);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase SHA-256 digest');

const pluginsSchema = z
  .strictObject({
    directory: directorySchema.optional(),
    allow: z
      .array(
        z.strictObject({
          id: providerIdSchema,
          path: z.string().optional(),
          manifestSha256: digestSchema,
          artifactSha256: digestSchema,
        }),
      )
      .max(100)
      .default([]),
  })
  .default({ allow: [] });

const fileSchema = z.strictObject({
  version: z.literal(1),
  server: z.strictObject({ host: hostSchema.optional(), port: portSchema.optional() }).default({}),
  logging: z.strictObject({ level: levelSchema.optional() }).default({}),
  scraper: scraperSchema,
  plugins: pluginsSchema,
  providers: z
    .record(
      providerIdSchema,
      z.strictObject({ enabled: z.boolean().default(false), config: z.unknown().optional() }),
    )
    .default({}),
});

export interface Settings {
  readonly server: { readonly host: string; readonly port: number };
  readonly logging: { readonly level: LogLevel };
  readonly scraper: NetworkLimits;
  readonly plugins: PluginSource;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
}

function invalid(issues: readonly string[]): never {
  throw new AppError('CONFIG_INVALID', 'Invalid configuration', issues);
}

function readConfigFile(path: string): unknown {
  let text: string;
  try {
    if (statSync(path).size > MAX_CONFIG_BYTES) return invalid(['configuration file is too large']);
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof AppError) throw error;
    return invalid(['configuration file cannot be read']);
  }
  try {
    return parse(text);
  } catch {
    // Parser messages quote the file, which may hold values that must not reach logs.
    return invalid(['configuration file is not valid YAML']);
  }
}

function fromEnvironment<T>(
  env: NodeJS.ProcessEnv,
  name: string,
  schema: z.ZodType<T>,
  convert: (value: string) => unknown = (value) => value,
): T | undefined {
  const value = env[name];
  if (value === undefined || value === '') return undefined;
  const parsed = schema.safeParse(convert(value));
  return parsed.success ? parsed.data : invalid([`${name} has an invalid value`]);
}

/** Precedence: defaults, then the YAML file, then environment variables. */
export function loadSettings(env: NodeJS.ProcessEnv): Settings {
  const path = env['TRICKSTER_CONFIG_FILE'];
  const source = path === undefined || path === '' ? { version: 1 } : readConfigFile(path);
  const parsed = fileSchema.safeParse(source);
  if (!parsed.success) {
    return invalid(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const file = parsed.data;
  const digits = (value: string) => (/^\d+$/.test(value) ? Number(value) : value);
  return {
    server: {
      host: fromEnvironment(env, 'TRICKSTER_HOST', hostSchema) ?? file.server.host ?? '127.0.0.1',
      port: fromEnvironment(env, 'TRICKSTER_PORT', portSchema, digits) ?? file.server.port ?? 8080,
    },
    logging: {
      level:
        fromEnvironment(env, 'TRICKSTER_LOG_LEVEL', levelSchema) ?? file.logging.level ?? 'info',
    },
    scraper: {
      ...DEFAULT_LIMITS,
      ...(Object.fromEntries(
        Object.entries(file.scraper).filter(([, value]) => value !== undefined),
      ) as Partial<NetworkLimits>),
    },
    plugins: {
      directory:
        fromEnvironment(env, 'TRICKSTER_PLUGIN_DIR', directorySchema) ?? file.plugins.directory,
      allow: file.plugins.allow,
    },
    providers: file.providers,
  };
}
