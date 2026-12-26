import {
  assertActive,
  ProviderError,
  renderRequestSchema,
  scraperRequestSchema,
  type Clock,
  type HttpMethod,
  type ProviderManifest,
  type RenderRequest,
  type RetryHint,
  type ScopedScraper,
  type ScraperBody,
  type ScraperRequest,
  type Transport,
} from '@trickstarr/sdk';
import { isDeepStrictEqual } from 'node:util';
import { createFakeClock } from './fakes.js';

export interface FixtureRoute {
  /** Defaults to any declared host. */
  readonly host?: string;
  readonly path: string;
  /** When given, the request query must match exactly. */
  readonly query?: Readonly<Record<string, string>>;
  /** Defaults to `http`. */
  readonly transport?: Transport;
  /** Defaults to `GET`. */
  readonly method?: HttpMethod;
  /** When given, the request body must match exactly. */
  readonly requestBody?: ScraperBody;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly error?: ProviderError;
}

export interface FixtureScraperOptions {
  readonly manifest: Pick<ProviderManifest, 'allowedHosts' | 'capabilities'>;
  readonly routes?: readonly FixtureRoute[];
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
  readonly deadline?: number;
  /** Every request rejects with this error. */
  readonly failWith?: ProviderError;
  /** Every request stays pending until the signal aborts. */
  readonly hang?: boolean;
}

export type RecordedRequest = ScraperRequest &
  Pick<RenderRequest, 'waitForSelector'> & { readonly transport: Transport };

export interface FixtureScraper extends ScopedScraper {
  readonly requests: readonly RecordedRequest[];
  /** Resolves when the first request arrives. */
  readonly firstRequest: Promise<void>;
}

function sameQuery(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): boolean {
  const keys = Object.keys(expected);
  return (
    keys.length === Object.keys(actual).length && keys.every((key) => actual[key] === expected[key])
  );
}

// How the runtime reads a response, repeated here because the toolkit may not import the server.
// `tests/integration/fixture-parity.test.ts` keeps the two alike.
const SCANNED_CHARACTERS = 65_536;
const MAX_RETRY_AFTER_MS = 604_800_000;
const REFUSAL_MARKERS =
  /cf-chl-|cf_chl_opt|g-recaptcha|h-captcha|captcha-delivery\.com|px-captcha|ddos-guard|<title>\s*(just a moment|attention required)/i;
const INTERSTITIAL_TITLE = /<title>\s*just a moment/i;
const INTERSTITIAL_SCRIPT = /cf_chl_opt|cf-chl-/i;

function isChallenge(status: number, mitigated: string | undefined, text: string): boolean {
  if (mitigated === 'challenge') return true;
  if (status >= 400) return REFUSAL_MARKERS.test(text);
  return INTERSTITIAL_TITLE.test(text) && INTERSTITIAL_SCRIPT.test(text);
}

function retryAfter(value: string | undefined, now: number): { retry?: RetryHint } {
  const text = value?.trim();
  if (text === undefined) return {};
  // Seconds or an HTTP date, and nothing else.
  let wait = Number.NaN;
  if (/^\d{1,9}$/.test(text)) wait = Number(text) * 1000;
  else if (/^[A-Za-z]{3},/.test(text)) wait = Math.max(0, Date.parse(text) - now);
  if (Number.isNaN(wait)) return {};
  return { retry: { retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, Math.ceil(wait)) } };
}

/** The error the runtime raises for a response instead of handing it to the provider. */
function refusal(route: FixtureRoute, now: number): ProviderError | undefined {
  const status = route.status ?? 200;
  const headers = Object.fromEntries(
    Object.entries(route.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const body = route.body ?? '';
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  const hint = retryAfter(headers['retry-after'], now);
  const message = `The source answered ${String(status)}`;

  if (isChallenge(status, headers['cf-mitigated'], text.slice(0, SCANNED_CHARACTERS))) {
    return new ProviderError('CHALLENGE_REQUIRED', 'The source asked for a challenge', hint);
  }
  if (status === 429) return new ProviderError('RATE_LIMITED', message, hint);
  if ([401, 403, 451].includes(status)) return new ProviderError('ACCESS_DENIED', message, hint);
  return status >= 500 ? new ProviderError('UNAVAILABLE', message, hint) : undefined;
}

/**
 * Offline scraper that enforces declared hosts, transports and methods like the runtime does, and
 * rejects the statuses the runtime rejects.
 */
export function createFixtureScraper(options: FixtureScraperOptions): FixtureScraper {
  const { manifest, routes = [], failWith, hang = false } = options;
  const signal = options.signal ?? new AbortController().signal;
  const clock = options.clock ?? createFakeClock();
  const deadline = options.deadline ?? Number.MAX_SAFE_INTEGER;
  const requests: RecordedRequest[] = [];
  let arrived: () => void = () => undefined;
  const firstRequest = new Promise<void>((resolve) => {
    arrived = resolve;
  });

  const match = async (transport: Transport, request: ScraperRequest): Promise<FixtureRoute> => {
    assertActive({ signal, clock, deadline });
    const schema = transport === 'http' ? scraperRequestSchema : renderRequestSchema;
    const parsed = schema.safeParse(request);
    if (!parsed.success || !manifest.allowedHosts.includes(request.host)) {
      throw new ProviderError('ACCESS_DENIED', `request to "${request.host}" is not allowed`);
    }
    if (!manifest.capabilities.transports.includes(transport)) {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', `transport "${transport}" is not declared`);
    }
    const sent: ScraperRequest = parsed.data;
    const method = sent.method ?? 'GET';
    if (transport === 'http' && !manifest.capabilities.httpMethods.includes(method)) {
      throw new ProviderError('UNSUPPORTED_CAPABILITY', `method "${method}" is not declared`);
    }
    requests.push({ ...sent, transport });
    arrived();

    if (hang) {
      await new Promise<never>((_, reject) => {
        const cancel = () => {
          reject(new ProviderError('CANCELLED', 'The call was cancelled'));
        };
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      });
    }
    if (failWith !== undefined) throw failWith;

    const route = routes.find(
      (candidate) =>
        (candidate.host ?? request.host) === request.host &&
        candidate.path === request.path &&
        (candidate.transport ?? 'http') === transport &&
        (candidate.method ?? 'GET') === method &&
        (candidate.requestBody === undefined ||
          isDeepStrictEqual(candidate.requestBody, sent.body)) &&
        (candidate.query === undefined || sameQuery(candidate.query, request.query ?? {})),
    );
    if (route === undefined) {
      const query = JSON.stringify(request.query ?? {});
      const line = `${transport} ${method} ${request.host}${request.path} ${query}`;
      throw new Error(`No fixture for ${line}`);
    }
    const failure = route.error ?? refusal(route, clock.now());
    if (failure !== undefined) throw failure;
    return route;
  };

  return {
    requests,
    firstRequest,
    fetch: async (request) => {
      const route = await match('http', request);
      const body = route.body ?? '';
      return {
        status: route.status ?? 200,
        headers: route.headers ?? {},
        body: typeof body === 'string' ? new TextEncoder().encode(body) : body,
      };
    },
    render: async (request) => {
      const route = await match('browser', request);
      const body = route.body ?? '';
      return {
        status: route.status ?? 200,
        html: typeof body === 'string' ? body : new TextDecoder().decode(body),
      };
    },
  };
}
