import type { Clock } from '@trickstarr/sdk';

export interface ThrottleLimits {
  readonly maxFailures: number;
  readonly windowMs: number;
  /** Bounds memory; the oldest entry is evicted first. */
  readonly maxClients: number;
}

export const DEFAULT_THROTTLE: ThrottleLimits = Object.freeze({
  maxFailures: 10,
  windowMs: 60_000,
  maxClients: 1024,
});

export interface FailureThrottle {
  /** Seconds the client must wait, or zero. */
  retryAfter(client: string): number;
  recordFailure(client: string): void;
}

export function createFailureThrottle(
  clock: Clock,
  limits: ThrottleLimits = DEFAULT_THROTTLE,
  onFailure: () => void = () => undefined,
): FailureThrottle {
  const clients = new Map<string, { failures: number; resetAt: number }>();

  const current = (client: string) => {
    const entry = clients.get(client);
    if (entry !== undefined && entry.resetAt <= clock.now()) {
      clients.delete(client);
      return undefined;
    }
    return entry;
  };

  return {
    retryAfter: (client) => {
      const entry = current(client);
      if (entry === undefined || entry.failures < limits.maxFailures) return 0;
      return Math.ceil((entry.resetAt - clock.now()) / 1000);
    },
    recordFailure: (client) => {
      onFailure();
      const entry = current(client);
      if (entry !== undefined) {
        entry.failures += 1;
        return;
      }
      if (clients.size >= limits.maxClients) {
        const oldest = clients.keys().next();
        if (!oldest.done) clients.delete(oldest.value);
      }
      clients.set(client, { failures: 1, resetAt: clock.now() + limits.windowMs });
    },
  };
}
