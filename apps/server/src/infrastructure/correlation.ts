import { AsyncLocalStorage } from 'node:async_hooks';

export interface Correlation {
  /** Runs `work`, and everything that follows from it, on behalf of a request. */
  readonly run: (requestId: string, work: () => void) => void;
  /** `undefined` for work that no request has caused. */
  readonly current: () => string | undefined;
}

/** Lets logs name the request that caused them, without every function having to pass it on. */
export function createCorrelation(): Correlation {
  const storage = new AsyncLocalStorage<string>();
  return Object.freeze({
    run: (requestId: string, work: () => void) => {
      storage.run(requestId, work);
    },
    current: () => storage.getStore(),
  });
}
