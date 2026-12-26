import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFixtureScraper } from '@trickstarr/provider-testing';
import {
  artifactSchema,
  searchPageSchema,
  type ArtifactInput,
  type Clock,
  type Provider,
  type ProviderContext,
  type ProviderManifestInput,
  type ReleaseCandidateInput,
  type SearchQuery,
} from '@trickstarr/sdk';
import {
  createApplication,
  staticProviderLoader,
  type Application,
  type ApplicationOptions,
} from '@trickstarr/server';
import { API_KEY, captureLogs, ENV, PASSWORD } from '../../../../tests/support/env.js';
import { sampleManifest, sampleProvider } from '../../../../tests/support/sample-provider.js';
import { fakeMagnet } from './resolution.js';

export const PUBLIC_URL = 'https://trickstarr.example/base';
export const KEY = { 'x-api-key': API_KEY };
export const basic = (password = PASSWORD, name = 'admin') => ({
  authorization: `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}`,
});

interface SearchPageInput {
  readonly items: readonly ReleaseCandidateInput[];
  readonly nextCursor?: string;
}

export interface FakeSource extends Partial<Omit<ProviderManifestInput, 'id'>> {
  readonly id: string;
  readonly enabled?: boolean;
  readonly find?: (
    query: SearchQuery,
    context: ProviderContext,
  ) => SearchPageInput | Promise<SearchPageInput>;
  /** For tests to write down what was asked. */
  readonly queries?: SearchQuery[];
  readonly get?: (ref: string, context: ProviderContext) => ArtifactInput | Promise<ArtifactInput>;
}

/** Fields of a fake source that do not belong into its manifest. */
const OWN: ReadonlySet<string> = new Set(['find', 'get', 'enabled', 'queries']);

function providerOf(source: FakeSource): Provider {
  const { find, get } = source;
  const manifest = Object.fromEntries(Object.entries(source).filter(([key]) => !OWN.has(key)));
  return sampleProvider({
    manifest: sampleManifest(manifest),
    search: async (query, context) =>
      searchPageSchema.parse((await find?.(query, context)) ?? { items: [] }),
    resolve: async (ref, context) =>
      artifactSchema.parse((await get?.(ref, context)) ?? fakeMagnet()),
  });
}

export interface ApiOptions extends Pick<
  ApplicationOptions,
  'routes' | 'adminRoutes' | 'uiDirectory' | 'network'
> {
  readonly sources?: readonly FakeSource[];
  readonly env?: NodeJS.ProcessEnv;
  /** Sections of the configuration file. */
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly clock?: Clock;
}

/** Starts the whole application around fake providers. Call `stop` after each test. */
export function createApiHarness() {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-api-'));
  const open: Application[] = [];
  let files = 0;

  return {
    start: async ({ sources = [], env = {}, settings = {}, clock, ...routes }: ApiOptions = {}) => {
      const file = join(directory, `${String((files += 1))}.yaml`);
      const providers = Object.fromEntries(
        sources.map(({ id, enabled = true }) => [id, { enabled }]),
      );
      // JSON is valid YAML.
      writeFileSync(file, JSON.stringify({ version: 1, providers, ...settings }));
      const logs = captureLogs();
      const application = await createApplication({
        env: {
          ...ENV,
          TRICKSTARR_LOG_LEVEL: 'debug',
          TRICKSTARR_PUBLIC_URL: PUBLIC_URL,
          TRICKSTARR_CONFIG_FILE: file,
          ...env,
        },
        // The plugin store brings its own loader.
        ...(env['TRICKSTARR_PLUGIN_MODE'] === 'managed' ||
        env['TRICKSTARR_PLUGIN_MODE'] === 'declarative'
          ? {}
          : { loader: staticProviderLoader(sources.map(providerOf)) }),
        ...(routes.network === undefined
          ? {
              scrapers: {
                create: (manifest, { signal }) =>
                  createFixtureScraper({ manifest, signal, routes: [] }),
              },
            }
          : {}),
        logDestination: logs.destination,
        // Whether the web UI has been built must not matter here. This directory has none.
        uiDirectory: directory,
        ...(clock === undefined ? {} : { clock }),
        ...routes,
      });
      open.push(application);
      const { app } = application;
      return {
        application,
        app,
        logs,
        get: (url: string, headers: Readonly<Record<string, string>> = KEY) =>
          app.inject({ url, headers }),
        post: (
          url: string,
          payload?: string | object,
          headers: Readonly<Record<string, string>> = KEY,
        ) =>
          app.inject({
            method: 'POST',
            url,
            headers,
            ...(payload === undefined ? {} : { payload }),
          }),
      };
    },
    stop: async () => {
      await Promise.all(open.splice(0).map((application) => application.stop()));
    },
    remove: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
