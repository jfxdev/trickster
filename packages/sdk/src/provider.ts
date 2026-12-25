import type { ProviderContext } from './context.js';
import type { ProviderHealth } from './health.js';
import type { JsonObject } from './json.js';
import type { ProviderManifest } from './manifest.js';
import type { ReleaseRef } from './opaque.js';
import type { SearchQuery } from './query.js';
import type { Artifact, SearchPage } from './release.js';

/**
 * A trusted adapter for exactly one source. Every method rejects only with `ProviderError`,
 * performs one bounded unit of work and leaves retries, caching and scheduling to the runtime.
 */
export interface Provider<C extends JsonObject = JsonObject> {
  readonly manifest: ProviderManifest;
  search(query: SearchQuery, context: ProviderContext<C>): Promise<SearchPage>;
  resolve(ref: ReleaseRef, context: ProviderContext<C>): Promise<Artifact>;
  health(context: ProviderContext<C>): Promise<ProviderHealth>;
}

/** Types a provider definition. A plugin module default-exports the result. */
export function defineProvider<C extends JsonObject = JsonObject>(
  provider: Provider<C>,
): Provider<C> {
  return Object.freeze(provider);
}
