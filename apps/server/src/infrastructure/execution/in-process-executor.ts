import type { ProviderContext, ScopedScraper } from '@trickster/sdk';
import { createExecutor } from '../../application/execution/create-executor.js';
import type { ProviderExecutor } from '../../application/execution/provider-executor.js';
import {
  createScopedContextFactory,
  type ContextDependencies,
} from '../../application/provider-context.js';
import type { ProviderRegistry } from '../../application/provider-registry.js';

/**
 * A provider that gives up after its first failed request may never look at the others. Their
 * rejection would otherwise be unhandled, and end the process.
 */
function handled<T>(request: Promise<T>): Promise<T> {
  request.catch(() => undefined);
  return request;
}

function withHandledRequests(context: ProviderContext): ProviderContext {
  const { scraper } = context;
  return Object.freeze({
    ...context,
    scraper: Object.freeze<ScopedScraper>({
      fetch: (request) => handled(scraper.fetch(request)),
      render: (request) => handled(scraper.render(request)),
    }),
  });
}

export interface InProcessExecutorOptions {
  /** Has already verified and loaded every enabled provider. */
  readonly registry: ProviderRegistry;
  readonly contexts: ContextDependencies;
}

/**
 * Runs trusted providers in this process. **This is not a sandbox**: a provider can block the
 * process, ignore cancellation and bypass its context. See ADR 013.
 */
export function createInProcessExecutor(options: InProcessExecutorOptions): ProviderExecutor {
  const { registry, contexts } = options;
  const createContext = createScopedContextFactory(contexts);
  return createExecutor({
    providers: registry.list(),
    clock: contexts.clock,
    logger: contexts.logger,
    invoke: ({ manifest, request, signal, deadline }) => {
      const entry = registry.require(manifest.id);
      const { provider } = entry;
      const context = withHandledRequests(createContext(entry, { signal, deadline }));
      switch (request.operation) {
        case 'search':
          return provider.search(request.query, context);
        case 'resolve':
          return provider.resolve(request.ref, context);
        case 'health':
          return provider.health(context);
      }
    },
  });
}
