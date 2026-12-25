import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockProvider } from '@trickster/provider-mock';
import { createFixtureScraper, validateConfig } from '@trickster/provider-testing';
import { searchPageSchema, searchQuerySchema } from '@trickster/sdk';
import {
  ajvConfigValidator,
  createApplication,
  staticProviderLoader,
  type ScraperFactory,
} from '@trickster/server';
import { afterAll, describe, expect, it } from 'vitest';
import { scenarios } from '../../providers/mock/tests/scenarios.js';
import { captureLogs, ENV } from '../support/env.js';
import { sampleProvider, sampleScenarios } from '../support/sample-provider.js';

const directory = mkdtempSync(join(tmpdir(), 'trickster-integration-'));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function configured(yaml: string): NodeJS.ProcessEnv {
  const path = join(directory, 'trickster.yaml');
  writeFileSync(path, yaml);
  return { ...ENV, TRICKSTER_CONFIG_FILE: path };
}

const scrapers: ScraperFactory = {
  create: (manifest, call) =>
    createFixtureScraper({
      manifest,
      signal: call.signal,
      routes: manifest.id === 'mock' ? scenarios.search.routes : sampleScenarios.search.routes,
    }),
};

// Registration is composition only: nothing under apps/server/src knows these providers.
const loader = staticProviderLoader([mockProvider, sampleProvider()]);

describe('adding providers', () => {
  it('registers them and serves a search without core changes', async () => {
    const application = await createApplication({
      env: configured(
        'version: 1\nproviders:\n  mock: { enabled: true, config: { maxResults: 2 } }\n  sample: { enabled: true }\n',
      ),
      loader,
      scrapers,
      logDestination: captureLogs().destination,
    });
    const query = searchQuerySchema.parse({ category: 'movie', title: 'paper' });

    const names: string[] = [];
    for (const { manifest } of application.registry.list()) {
      const entry = application.registry.require(manifest.id);
      const context = application.createContext(entry, {
        signal: new AbortController().signal,
        timeoutMs: 1000,
      });
      const page = searchPageSchema.parse(await entry.provider.search(query, context));
      names.push(...page.items.map((item) => item.metadata.name));
    }

    expect(names).toEqual(['The Paper Lighthouse', 'Harbor of Clocks', 'Sample Reel']);
    await application.stop();
  });

  it('keeps a disabled provider out of service', async () => {
    const application = await createApplication({
      env: configured('version: 1\nproviders: { sample: { enabled: true } }\n'),
      loader,
      logDestination: captureLogs().destination,
    });
    expect(() => application.registry.require('mock')).toThrow('disabled');
    await application.stop();
  });

  it('refuses to start on invalid provider configuration', async () => {
    await expect(
      createApplication({
        env: configured('version: 1\nproviders: { mock: { enabled: true, config: { x: 1 } } }\n'),
        loader,
        logDestination: captureLogs().destination,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDERS_INVALID' });
  });

  it('ships no provider by default', async () => {
    const application = await createApplication({
      env: ENV,
      logDestination: captureLogs().destination,
    });
    expect(application.registry.list()).toEqual([]);
    await application.stop();
  });
});

describe('conformance and server agree on configuration', () => {
  it.each([{}, { maxResults: 1 }, { maxResults: 0 }, { maxResults: '1' }, { other: true }])(
    'on %j',
    (config) => {
      const schema = mockProvider.manifest.configSchema;
      const server = ajvConfigValidator.validate(schema, config);
      const toolkit = validateConfig(schema, config);
      expect(toolkit.ok).toBe(server.ok);
      if (toolkit.ok && server.ok) expect(toolkit.value).toEqual(server.value);
    },
  );
});
