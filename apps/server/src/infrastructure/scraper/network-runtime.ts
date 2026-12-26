import {
  assertActive,
  ProviderError,
  renderRequestSchema,
  scraperRequestSchema,
  type Clock,
  type Logger,
  type ProviderManifest,
  type ScopedScraper,
  type Transport,
} from '@trickstarr/sdk';
import type { z } from 'zod';
import {
  createGovernor,
  type Governor,
  type SourceStatus,
} from '../../application/network/governor.js';
import type { RecordOperation } from '../../application/instrumentation.js';
import type { NetworkLimits } from '../../application/network/limits.js';
import type { ScraperFactory } from '../../application/ports.js';
import { createAdBlocker } from './ad-blocker.js';
import { createBrowserPool } from './browser-pool.js';
import { createDialer, systemNetworkIo, type NetworkIo } from './dialer.js';
import { loadFilterLists } from './filter-lists.js';
import { createHttpClient } from './http-client.js';
import { createRenderer } from './renderer.js';
import { createTlsIdentity } from './tls-identity.js';
import { PolicyViolation } from './violation.js';

/** Substitutes for the operating system, used by tests. Nothing in the configuration sets them. */
export interface NetworkOverrides {
  readonly io?: NetworkIo;
  /** Certificate authority of fixture servers, for both transports. */
  readonly ca?: string;
  readonly filterDirectory?: URL;
}

export interface NetworkRuntimeOptions extends NetworkOverrides {
  readonly limits: NetworkLimits;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: NodeJS.ProcessEnv;
  readonly record?: RecordOperation;
}

export interface NetworkRuntime {
  readonly scrapers: ScraperFactory;
  status(providerId: string): SourceStatus;
  readonly load: Governor['load'];
  readonly resetCircuit: Governor['resetCircuit'];
  close(graceMs: number): Promise<void>;
}

/** Without a version: sources, and pages that a browser opens, need not know which one runs. */
export const USER_AGENT = 'Trickstarr';

function accept<S extends z.ZodType>(
  schema: S,
  request: unknown,
  manifest: ProviderManifest,
  transport: Transport,
): z.output<S> {
  const parsed = schema.safeParse(request);
  if (!parsed.success) throw new PolicyViolation('The request is not valid');
  const { host } = parsed.data as { host: string };
  if (!manifest.allowedHosts.includes(host)) {
    throw new PolicyViolation(`"${host}" is not a declared host`);
  }
  if (!manifest.capabilities.transports.includes(transport)) {
    throw new ProviderError('UNSUPPORTED_CAPABILITY', `transport "${transport}" is not declared`);
  }
  return parsed.data;
}

/** The shared scraper: policy, pacing and both transports behind the SDK's port. */
export function createNetworkRuntime(options: NetworkRuntimeOptions): NetworkRuntime {
  const { limits, clock, logger, env, ca } = options;
  const { lists, missing } = loadFilterLists(options.filterDirectory);
  if (missing.length > 0) {
    logger.warn('filter lists are not downloaded; only built-in rules block ads', {
      missing: missing.join(', '),
    });
  }
  const dialer = createDialer(options.io ?? systemNetworkIo);
  const identity = createTlsIdentity();
  const pool = createBrowserPool({
    env,
    trustedKey: identity.pin,
    onLaunchFailure: (error) => {
      logger.error('the browser could not be started', { reason: error.message.slice(0, 500) });
    },
  });
  const http = createHttpClient({
    dialer,
    clock,
    userAgent: USER_AGENT,
    maxResponseBytes: limits.maxResponseBytes,
    maxRedirects: limits.maxRedirects,
    ...(ca === undefined ? {} : { ca }),
  });
  const render = createRenderer({
    pool,
    dialer,
    identity,
    ca,
    blocker: createAdBlocker(lists),
    clock,
    userAgent: USER_AGENT,
    maxResponseBytes: limits.maxResponseBytes,
    maxRequests: limits.renderMaxRequests,
    maxBytes: limits.renderMaxBytes,
  });
  const governor: Governor = createGovernor({
    clock,
    limits,
    ...(options.record === undefined ? {} : { record: options.record }),
    onChange: ({ providerId, health, retryAfterMs }) => {
      logger.warn('source health changed', { providerId, health, retryAfterMs });
    },
  });

  /** Records what our own policy refused, which usually means a provider needs attention. */
  async function reporting<T>(providerId: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PolicyViolation) {
        logger.warn('request denied by network policy', { providerId, reason: error.message });
      }
      throw error;
    }
  }

  function create(
    manifest: ProviderManifest,
    call: { readonly signal: AbortSignal; readonly deadline: number },
  ): ScopedScraper {
    const { id: providerId, allowedHosts, ratePolicy: policy } = manifest;
    const base = { providerId, policy, signal: call.signal, deadline: call.deadline };
    const active = () => {
      assertActive({ ...call, clock });
    };

    return Object.freeze({
      fetch: (input) =>
        reporting(providerId, () => {
          active();
          const request = accept(scraperRequestSchema, input, manifest, 'http');
          const method = request.method ?? 'GET';
          if (!manifest.capabilities.httpMethods.includes(method)) {
            throw new ProviderError('UNSUPPORTED_CAPABILITY', `method "${method}" is not declared`);
          }
          return governor.run({ ...base, kind: 'http', idempotent: method === 'GET' }, (attempt) =>
            http(request, { ...attempt, allowedHosts }),
          );
        }),
      render: (input) =>
        reporting(providerId, () => {
          active();
          const request = accept(renderRequestSchema, input, manifest, 'browser');
          // A page may do anything between two reads, so a render is never repeated.
          return governor.run({ ...base, kind: 'browser', idempotent: false }, (attempt) =>
            render(request, {
              ...attempt,
              allowedHosts,
              onBlocked: ({ ads, denied }) => {
                logger.debug('page requests blocked', { providerId, ads, denied });
              },
            }),
          );
        }),
    } satisfies ScopedScraper);
  }

  return Object.freeze({
    scrapers: Object.freeze({ create }),
    status: (providerId: string) => governor.status(providerId),
    load: () => governor.load(),
    resetCircuit: (providerId: string) => governor.resetCircuit(providerId),
    close: async (graceMs: number) => {
      await governor.close(graceMs);
      await pool.close();
    },
  });
}
