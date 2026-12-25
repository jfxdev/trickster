import { z } from 'zod';
import { ProviderError } from './errors.js';
import type { JsonObject, JsonValue } from './json.js';
import { isExactHostname } from './manifest.js';

function isScraperPath(path: string): boolean {
  // A leading "//" or a backslash would let a path change the host when turned into a URL.
  return path.startsWith('/') && !path.startsWith('//') && /^[^\\?#\s]*$/.test(path);
}

/** A request is a declared host plus a path. Arbitrary URLs cannot be expressed. */
export const scraperRequestSchema = z.strictObject({
  host: z.string().refine(isExactHostname, 'must be an exact hostname'),
  path: z.string().max(2048).refine(isScraperPath, 'must be an absolute path without a query'),
  query: z.record(z.string(), z.string().max(2048)).optional(),
});
export type ScraperRequest = z.output<typeof scraperRequestSchema>;
export type RenderRequest = ScraperRequest & { readonly waitForSelector?: string };

export interface ScraperResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface RenderedPage {
  readonly status: number;
  readonly html: string;
}

/**
 * Network access, bound by the runtime to one provider, its declared hosts, and the call's
 * signal and deadline. Rejects with `ProviderError` for rate limits, challenges, denied access,
 * timeouts, cancellation and unreachable sources.
 */
export interface ScopedScraper {
  fetch(request: ScraperRequest): Promise<ScraperResponse>;
  render(request: RenderRequest): Promise<RenderedPage>;
}

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
}

/** Cache namespaced by the runtime to one provider and version. Never store credentials. */
export interface ScopedCache {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ProviderContext<C extends JsonObject = JsonObject> {
  /** Validated against the manifest's `configSchema`, with defaults applied. */
  readonly config: Readonly<C>;
  readonly scraper: ScopedScraper;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly cache?: ScopedCache;
  readonly signal: AbortSignal;
  /** Epoch milliseconds by which the call must have finished. */
  readonly deadline: number;
}

/** Throws `CANCELLED` or `TIMEOUT` if the call must not continue. */
export function assertActive(
  context: Pick<ProviderContext, 'signal' | 'clock' | 'deadline'>,
): void {
  if (context.signal.aborted) {
    const reason: unknown = context.signal.reason;
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      throw new ProviderError('TIMEOUT', 'The deadline elapsed');
    }
    throw new ProviderError('CANCELLED', 'The call was cancelled');
  }
  if (context.clock.now() >= context.deadline) {
    throw new ProviderError('TIMEOUT', 'The deadline elapsed');
  }
}
