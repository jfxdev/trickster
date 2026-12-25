import type { Provider } from '@trickster/sdk';
import type { ProviderLoader } from '../application/ports.js';

/** Serves providers that are already in memory. The directory loader is issue #6. */
export function staticProviderLoader(providers: readonly Provider[]): ProviderLoader {
  return {
    discover: () =>
      Promise.resolve(
        providers.map((provider, index) => ({
          origin: `static:${String(index)}`,
          manifest: provider.manifest,
          load: () => Promise.resolve(provider),
        })),
      ),
  };
}
