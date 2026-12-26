import { isProviderError, type Clock, type Logger, type ScraperResponse } from '@trickstarr/sdk';
import { createGovernor } from '../../application/network/governor.js';
import { DEFAULT_LIMITS } from '../../application/network/limits.js';
import {
  ACQUISITION_TIMEOUT_MS,
  MAX_ARCHIVE_BYTES,
  MAX_CONCURRENT_ACQUISITIONS,
  MAX_METADATA_BYTES,
} from '../../application/plugins/acquisition/limits.js';
import type { AcquisitionCall } from '../../application/plugins/acquisition/ports.js';
import { PluginAcquisitionError } from '../../domain/plugin-acquisition.js';
import { createDialer, systemNetworkIo, type NetworkIo } from '../scraper/dialer.js';
import { createHttpClient, ResponseTooLarge } from '../scraper/http-client.js';
import { USER_AGENT } from '../scraper/network-runtime.js';
import { PolicyViolation } from '../scraper/violation.js';

/** What a source may be asked for: always a path of a host that is fixed in the code. */
export interface RemoteRequest {
  /** Whose rate limit, retries and cooldown apply. */
  readonly source: 'npm' | 'github';
  readonly host: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface RemoteClient {
  /** Reads a description as JSON. Never follows a redirect. */
  json(request: RemoteRequest, call: AcquisitionCall): Promise<unknown>;
  /** Downloads a file. Follows redirects to `redirectHosts` and the host itself only. */
  download(
    request: RemoteRequest & { readonly redirectHosts: readonly string[] },
    call: AcquisitionCall,
  ): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface RemoteClientOptions {
  readonly clock: Clock;
  readonly logger: Logger;
  /** Test substitutes for the network. */
  readonly io?: NetworkIo;
  readonly ca?: string;
}

// An installation takes two or three requests, and usually follows a preview with as many.
const RATE = { requestsPerSecond: 1, burst: 8 };
const LIMITS = Object.freeze({
  ...DEFAULT_LIMITS,
  ...RATE,
  globalRequestsPerSecond: 2,
  globalBurst: 16,
  httpConcurrency: MAX_CONCURRENT_ACQUISITIONS,
  sourceConcurrency: MAX_CONCURRENT_ACQUISITIONS,
  queueSize: MAX_CONCURRENT_ACQUISITIONS,
  deadlineMs: ACQUISITION_TIMEOUT_MS,
});
const MAX_REDIRECTS = 3;

/** Never passes on what the network said, because it may contain a signed URL. */
function translated(error: unknown): PluginAcquisitionError {
  if (error instanceof PluginAcquisitionError) return error;
  if (error instanceof ResponseTooLarge) {
    return new PluginAcquisitionError('TOO_LARGE', 'the source sent more than is allowed');
  }
  if (error instanceof PolicyViolation) {
    return new PluginAcquisitionError(
      'DESTINATION_REFUSED',
      'the source led to a destination that is not allowed',
    );
  }
  const { code, retry } = isProviderError(error) ? error : { code: undefined, retry: undefined };
  const failed = (...[reason, message]: ConstructorParameters<typeof PluginAcquisitionError>) =>
    new PluginAcquisitionError(reason, message, retry?.retryAfterMs);
  switch (code) {
    case 'RATE_LIMITED':
      return failed('RATE_LIMITED', 'the source accepts no more requests for now');
    case 'ACCESS_DENIED':
    case 'CHALLENGE_REQUIRED':
      return failed('SOURCE_REFUSED', 'the source refused the request');
    case 'TIMEOUT':
      return failed('TIMEOUT', 'the source took too long');
    case 'CANCELLED':
      return failed('CANCELLED', 'the acquisition was cancelled');
    default:
      return failed('SOURCE_UNAVAILABLE', 'the source could not be reached');
  }
}

function assertFound({ status }: ScraperResponse): void {
  if (status === 200) return;
  if (status === 404 || status === 410) {
    throw new PluginAcquisitionError('NOT_FOUND', 'the source does not have it, or not publicly');
  }
  if (status >= 300 && status < 400) {
    // Following would install something under a name that now may belong to somebody else.
    throw new PluginAcquisitionError('NOT_FOUND', 'it has moved; select it by its current name');
  }
  throw new PluginAcquisitionError('SOURCE_INVALID', 'the source gave an unexpected answer');
}

/**
 * The way to npm and GitHub: the dialer, TLS and HTTP code of the shared scraper, and a governor
 * of its own, so that providers and installations cannot use up each other's requests.
 */
export function createRemoteClient(options: RemoteClientOptions): RemoteClient {
  const { clock, logger, io = systemNetworkIo, ca } = options;
  const transport = {
    dialer: createDialer(io),
    clock,
    userAgent: USER_AGENT,
    ...(ca === undefined ? {} : { ca }),
  };
  const describe = createHttpClient({
    ...transport,
    maxResponseBytes: MAX_METADATA_BYTES,
    maxRedirects: 0,
    returnRedirects: true,
  });
  const fetchFile = createHttpClient({
    ...transport,
    maxResponseBytes: MAX_ARCHIVE_BYTES,
    maxRedirects: MAX_REDIRECTS,
    verbatim: true,
  });
  const governor = createGovernor({
    clock,
    limits: LIMITS,
    onChange: ({ providerId: source, health, retryAfterMs }) => {
      logger.warn('plugin source health changed', { source, health, retryAfterMs });
    },
  });

  async function get(
    http: typeof describe,
    { source, host, path, headers }: RemoteRequest,
    redirectHosts: readonly string[],
    call: AcquisitionCall,
  ): Promise<Uint8Array> {
    try {
      const response = await governor.run(
        {
          providerId: source,
          policy: { ...RATE, maxConcurrency: MAX_CONCURRENT_ACQUISITIONS },
          kind: 'http',
          idempotent: true,
          ...call,
        },
        (attempt) =>
          http({ host, path, headers }, { ...attempt, allowedHosts: [host, ...redirectHosts] }),
      );
      assertFound(response);
      return response.body;
    } catch (error) {
      throw translated(error);
    }
  }

  return Object.freeze<RemoteClient>({
    async json(request, call) {
      const body = await get(describe, request, [], call);
      try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
      } catch {
        // Parser messages quote what was sent.
        throw new PluginAcquisitionError('SOURCE_INVALID', 'the source did not answer with JSON');
      }
    },
    download: (request, call) => get(fetchFile, request, request.redirectHosts, call),
    close: () => governor.close(0),
  });
}
