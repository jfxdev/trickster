import { createFakeLogger } from '@trickstarr/provider-testing';
import { providerManifestSchema, type ProviderManifestInput } from '@trickstarr/sdk';
import { DEFAULT_LIMITS, type NetworkLimits } from '@trickstarr/server';
import { createNetworkRuntime } from '../../src/infrastructure/scraper/network-runtime.js';
import { systemClock } from '../../src/infrastructure/system-clock.js';
import { sampleManifestInput } from '../../../../tests/support/sample-provider.js';
import { CDN, SITE, type FixtureNetwork } from './fixture-network.js';

/** Fast enough for tests that are not about pacing. */
export const FAST: NetworkLimits = {
  ...DEFAULT_LIMITS,
  requestsPerSecond: 10,
  burst: 20,
  globalRequestsPerSecond: 50,
  globalBurst: 100,
  deadlineMs: 20_000,
  maxRetries: 0,
};

export function manifest(id: string, overrides: Partial<ProviderManifestInput> = {}) {
  return providerManifestSchema.parse({
    ...sampleManifestInput,
    id,
    capabilities: {
      transports: ['http', 'browser'],
      httpMethods: ['GET', 'POST'],
      pagination: { mode: 'none' },
      searchFields: [],
    },
    allowedHosts: [SITE, CDN],
    ratePolicy: { requestsPerSecond: 100, burst: 100, maxConcurrency: 1 },
    ...overrides,
  });
}

export function startRuntime(network: FixtureNetwork, limits: Partial<NetworkLimits> = {}) {
  const logger = createFakeLogger();
  const runtime = createNetworkRuntime({
    ...network.overrides,
    limits: { ...FAST, ...limits },
    clock: systemClock,
    logger,
    env: process.env,
  });
  const scraper = (
    id = 'sample',
    overrides: Partial<ProviderManifestInput> = {},
    signal: AbortSignal = new AbortController().signal,
    timeoutMs = 20_000,
  ) =>
    runtime.scrapers.create(manifest(id, overrides), {
      signal,
      deadline: Date.now() + timeoutMs,
    });
  return { runtime, logger, scraper };
}
