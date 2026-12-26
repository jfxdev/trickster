import { readFileSync, statSync } from 'node:fs';
import { displayText, isExactVersion, providerIdSchema, type Category } from '@trickstarr/sdk';
import { isAbsolute } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { API_CEILINGS, DEFAULT_API, type ApiSettings } from '../application/admission/settings.js';
import {
  CACHE_CEILINGS,
  CACHE_MAY_BE_ZERO,
  DEFAULT_CACHE,
  type CacheSettings,
} from '../application/cache/settings.js';
import {
  DEFAULT_LIMITS,
  LIMIT_CEILINGS,
  MAY_BE_ZERO,
  type NetworkLimits,
} from '../application/network/limits.js';
import {
  DEFAULT_PLUGIN_STORE,
  PLUGIN_STORE_CEILINGS,
  type PluginStoreLimits,
} from '../application/plugins/settings.js';
import { MAX_VERSION_LENGTH } from '../application/plugins/inspect-package.js';
import type { DeclarativePlugin } from '../application/plugins/reconcile-plugins.js';
import type { ProviderSettings } from '../application/provider-registry.js';
import {
  DEFAULT_RANKING,
  SIGNALS,
  WEIGHT_BOUNDS,
  type RankingSettings,
  type Signal,
} from '../application/ranking/settings.js';
import {
  DEFAULT_RESOLUTION,
  RESOLUTION_CEILINGS,
  type ResolutionSettings,
} from '../application/resolution/settings.js';
import { MAX_FEED_TITLES, NO_FEED, type FeedSettings } from '../application/search/feed.js';
import {
  DEFAULT_SEARCH,
  SEARCH_CEILINGS,
  type SearchSettings,
} from '../application/search/settings.js';
import { AppError } from '../domain/errors.js';
import {
  isRemoteSelection,
  parseArchiveDigest,
  type RemoteSelection,
} from '../domain/plugin-acquisition.js';
import type { PluginSource } from '../domain/plugin.js';
import { isSafeRelativePath } from './plugins/confined-file.js';

export const CONFIG_SCHEMA_VERSION = 1;

const MAX_CONFIG_BYTES = 256 * 1024;

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const hostSchema = z.string().min(1).max(253);
const portSchema = z.int().min(0).max(65_535);
const levelSchema = z.enum(LOG_LEVELS);

/**
 * Where clients reach the service. Links are built from it and never from a request, whose `Host` header
 * anybody can choose.
 */
const publicUrlSchema = z
  .string()
  .max(500)
  .refine((value) => {
    if (!/^https?:\/\/[\x21-\x7E]+$/i.test(value) || !URL.canParse(value)) return false;
    const { username, password } = new URL(value);
    return username === '' && password === '' && !/[?#]/.test(value);
  }, 'must be an http(s) URL without credentials, query or fragment')
  .transform((value) => new URL(value).href.replace(/\/+$/, ''));

/** Addresses and networks only. A network that covers everything would trust everybody. */
const proxySchema = z
  .union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()], 'must be an IP address or a CIDR range')
  .refine((value) => !value.endsWith('/0'), 'must not cover every address');
const proxiesSchema = z.array(proxySchema).max(50);

type Limits<K extends string> = Readonly<Record<K, number>>;

/** Every limit may be changed, but never beyond its ceiling. */
function limitsSchema<K extends string>(
  ceilings: Limits<K>,
  mayBeZero: ReadonlySet<K> = new Set(),
  fractional: ReadonlySet<string> = new Set(),
) {
  return z
    .strictObject(
      Object.fromEntries(
        (Object.keys(ceilings) as K[]).map((name) => {
          const value = fractional.has(name)
            ? z.number().min(0.01)
            : z.int().min(mayBeZero.has(name) ? 0 : 1);
          return [name, value.max(ceilings[name]).optional()];
        }),
      ) as Record<K, z.ZodOptional<z.ZodNumber>>,
    )
    .default({} as never);
}

const weightsSchema = z
  .strictObject(
    Object.fromEntries(
      SIGNALS.map((signal) => {
        const { min, max } = WEIGHT_BOUNDS[signal];
        return [signal, z.int().min(min).max(max).optional()];
      }),
    ) as Record<Signal, z.ZodOptional<z.ZodInt>>,
  )
  .default({} as never);

function withDefaults<T extends object>(defaults: T, changes: object): T {
  const set = Object.entries(changes).filter(([, value]) => value !== undefined);
  return { ...defaults, ...(Object.fromEntries(set) as Partial<T>) };
}

/** As in a query, so that a mistake is found at startup and not with every request. */
const feedTitlesSchema = z.array(displayText(200)).max(MAX_FEED_TITLES).optional();

const directorySchema = z.string().min(1).max(4096);
export const PLUGIN_MODES = ['manual', 'managed', 'declarative'] as const;
export type PluginMode = (typeof PLUGIN_MODES)[number];
const modeSchema = z.enum(PLUGIN_MODES);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase SHA-256 digest');

const declaredPluginSchema = z.strictObject({
  id: providerIdSchema,
  version: z.string().max(MAX_VERSION_LENGTH).refine(isExactVersion, 'must be an exact version'),
  enabled: z.boolean(),
  trusted: z.literal(true, 'must explicitly approve trusted code'),
  manifestSha256: digestSchema,
  artifactSha256: digestSchema,
  archiveDigest: z
    .string()
    .refine((digest) => parseArchiveDigest(digest) !== undefined, 'must be an archive digest'),
  source: z.union([
    z.strictObject({
      type: z.literal('local'),
      path: z
        .string()
        .max(1024)
        .refine(
          (path) => isSafeRelativePath(path) && path.endsWith('.tgz'),
          'must be a relative .tgz path inside the bundle directory',
        ),
    }),
    z.custom<RemoteSelection>(isRemoteSelection, 'must name one exact npm or GitHub archive'),
  ]),
});

const pluginsSchema = z
  .strictObject({
    mode: modeSchema.optional(),
    store: limitsSchema(PLUGIN_STORE_CEILINGS),
    bundleDirectory: directorySchema.refine(isAbsolute, 'must be an absolute path').optional(),
    desired: z
      .array(declaredPluginSchema)
      .max(PLUGIN_STORE_CEILINGS.maxPlugins)
      .refine(
        (plugins) => new Set(plugins.map(({ id }) => id)).size === plugins.length,
        'must have unique plugin IDs',
      )
      .optional(),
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
  .default({ allow: [], store: {} });

const fileSchema = z.strictObject({
  version: z.literal(CONFIG_SCHEMA_VERSION),
  server: z
    .strictObject({
      host: hostSchema.optional(),
      port: portSchema.optional(),
      publicUrl: publicUrlSchema.optional(),
      trustedProxies: proxiesSchema.optional(),
      allowInsecureHttp: z.boolean().optional(),
    })
    .default({}),
  api: limitsSchema(API_CEILINGS),
  logging: z.strictObject({ level: levelSchema.optional() }).default({}),
  data: z.strictObject({ directory: directorySchema.optional() }).default({}),
  scraper: limitsSchema(
    LIMIT_CEILINGS,
    MAY_BE_ZERO,
    new Set(['requestsPerSecond', 'globalRequestsPerSecond']),
  ),
  search: limitsSchema(SEARCH_CEILINGS, new Set(['queueSize'])),
  ranking: z.strictObject({ weights: weightsSchema }).default({ weights: {} }),
  torznab: z
    .strictObject({
      feed: z
        .strictObject({
          movie: feedTitlesSchema,
          series: feedTitlesSchema,
          game: feedTitlesSchema,
        } satisfies Record<Category, unknown>)
        .default({}),
    })
    .default({ feed: {} }),
  resolution: limitsSchema(RESOLUTION_CEILINGS),
  cache: limitsSchema(CACHE_CEILINGS, CACHE_MAY_BE_ZERO),
  plugins: pluginsSchema,
  providers: z
    .record(
      providerIdSchema,
      z.strictObject({
        enabled: z.boolean().optional(),
        priority: z.int().min(-100).max(100).default(0),
        config: z.unknown().optional(),
      }),
    )
    .default({}),
});

export interface ServerSettings {
  readonly host: string;
  readonly port: number;
  /** Where clients reach the service, without a slash at the end. */
  readonly publicUrl: string | undefined;
  /** Reverse proxies whose statements about the address of a client and its use of TLS are believed. */
  readonly trustedProxies: readonly string[];
  /** Lets the operator in without TLS. The password and the session can then be read on the way. */
  readonly allowInsecureHttp: boolean;
}

export interface Settings {
  readonly safeMode: boolean;
  readonly server: ServerSettings;
  readonly api: ApiSettings;
  readonly logging: { readonly level: LogLevel };
  readonly scraper: NetworkLimits;
  readonly search: SearchSettings;
  readonly ranking: RankingSettings;
  readonly torznab: { readonly feed: FeedSettings };
  readonly resolution: ResolutionSettings;
  readonly cache: CacheSettings;
  /** Only used in the mode `manual`. */
  readonly plugins: PluginSource;
  readonly pluginStore: {
    readonly mode: PluginMode;
    /** Holds persistent state in the managed and declarative modes. */
    readonly dataDirectory: string;
    readonly limits: PluginStoreLimits;
  };
  readonly declaration?: {
    readonly desired: readonly DeclarativePlugin[];
    readonly bundleDirectory: string | undefined;
  };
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

/** The plugin store decides what is installed and enabled. A second opinion is refused. */
function assertSingleSource(
  { directory, allow }: PluginSource,
  providers: z.output<typeof fileSchema>['providers'],
): void {
  const issues = [
    ...(directory === undefined ? [] : ['plugins.directory or TRICKSTARR_PLUGIN_DIR']),
    ...(allow.length === 0 ? [] : ['plugins.allow']),
    ...Object.entries(providers).flatMap(([id, { enabled }]) =>
      enabled === undefined ? [] : [`providers.${id}.enabled`],
    ),
  ];
  if (issues.length > 0) {
    invalid(issues.map((name) => `${name}: only allowed in manual plugin mode`));
  }
}

/** Precedence: defaults, then the YAML file, then environment variables. */
export function loadSettings(env: NodeJS.ProcessEnv): Settings {
  const path = env['TRICKSTARR_CONFIG_FILE'];
  const source =
    path === undefined || path === '' ? { version: CONFIG_SCHEMA_VERSION } : readConfigFile(path);
  const parsed = fileSchema.safeParse(source);
  if (!parsed.success) {
    return invalid(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const file = parsed.data;
  const plugins: PluginSource = {
    directory:
      fromEnvironment(env, 'TRICKSTARR_PLUGIN_DIR', directorySchema) ?? file.plugins.directory,
    allow: file.plugins.allow,
  };
  const mode =
    fromEnvironment(env, 'TRICKSTARR_PLUGIN_MODE', modeSchema) ?? file.plugins.mode ?? 'manual';
  if (mode !== 'manual') assertSingleSource(plugins, file.providers);
  const { desired, bundleDirectory } = file.plugins;
  if (mode !== 'declarative' && (desired !== undefined || bundleDirectory !== undefined)) {
    return invalid([
      'plugins.desired and plugins.bundleDirectory are only allowed in declarative mode',
    ]);
  }
  if (mode === 'declarative' && desired === undefined) {
    return invalid(['plugins.desired is required in declarative mode, even when empty']);
  }
  if (
    bundleDirectory === undefined &&
    desired?.some(({ source }) => source.type === 'local') === true
  ) {
    return invalid(['plugins.bundleDirectory is required for local bundles']);
  }
  const digits = (value: string) => (/^\d+$/.test(value) ? Number(value) : value);
  const flag = (value: string) => (value === 'true' ? true : value === 'false' ? false : value);
  const list = (value: string) => value.split(',').map((item) => item.trim());
  return {
    safeMode: fromEnvironment(env, 'TRICKSTARR_SAFE_MODE', z.boolean(), flag) ?? false,
    server: {
      host: fromEnvironment(env, 'TRICKSTARR_HOST', hostSchema) ?? file.server.host ?? '127.0.0.1',
      port: fromEnvironment(env, 'TRICKSTARR_PORT', portSchema, digits) ?? file.server.port ?? 8080,
      publicUrl:
        fromEnvironment(env, 'TRICKSTARR_PUBLIC_URL', publicUrlSchema) ?? file.server.publicUrl,
      trustedProxies:
        fromEnvironment(env, 'TRICKSTARR_TRUSTED_PROXIES', proxiesSchema, list) ??
        file.server.trustedProxies ??
        [],
      allowInsecureHttp:
        fromEnvironment(env, 'TRICKSTARR_ALLOW_INSECURE_HTTP', z.boolean(), flag) ??
        file.server.allowInsecureHttp ??
        false,
    },
    api: withDefaults(DEFAULT_API, file.api),
    logging: {
      level:
        fromEnvironment(env, 'TRICKSTARR_LOG_LEVEL', levelSchema) ?? file.logging.level ?? 'info',
    },
    scraper: withDefaults(DEFAULT_LIMITS, file.scraper),
    search: withDefaults(DEFAULT_SEARCH, file.search),
    ranking: { weights: withDefaults(DEFAULT_RANKING.weights, file.ranking.weights) },
    torznab: { feed: withDefaults(NO_FEED, file.torznab.feed) },
    resolution: withDefaults(DEFAULT_RESOLUTION, file.resolution),
    cache: withDefaults(DEFAULT_CACHE, file.cache),
    plugins,
    pluginStore: {
      mode,
      dataDirectory:
        fromEnvironment(env, 'TRICKSTARR_DATA_DIR', directorySchema) ??
        file.data.directory ??
        '/data',
      limits: withDefaults(DEFAULT_PLUGIN_STORE, file.plugins.store),
    },
    ...(desired === undefined ? {} : { declaration: { desired, bundleDirectory } }),
    providers: Object.fromEntries(
      Object.entries(file.providers).map(([id, { enabled = false, ...provider }]) => [
        id,
        { enabled, ...provider },
      ]),
    ),
  };
}
