import { ProviderError } from '@trickstarr/sdk';
import { abortError } from './failure.js';

export type SlotKind = 'http' | 'browser';

export interface SlotRequest<K extends string = SlotKind> {
  readonly providerId: string;
  readonly kind: K;
  readonly maxPerSource: number;
  readonly signal: AbortSignal;
}

export interface SchedulerOptions<K extends string = SlotKind> {
  readonly slots: Readonly<Record<K, number>>;
  readonly queueSize: number;
}

export interface SchedulerLoad<K extends string = string> {
  readonly queued: number;
  readonly queueSize: number;
  /** Requests since startup that found the queue full. */
  readonly refused: number;
  readonly slots: Readonly<Record<K, { readonly used: number; readonly size: number }>>;
}

export interface Scheduler<K extends string = SlotKind> {
  /** Resolves with a function that frees the slot. */
  acquire(request: SlotRequest<K>): Promise<() => void>;
  stats(providerId: string): { readonly active: number; readonly queued: number };
  /** Of all sources together. */
  load(): SchedulerLoad<K>;
  /** Rejects everything queued and accepts nothing more. */
  close(): void;
  /** Resolves once no slot is held. */
  idle(): Promise<void>;
}

interface Waiter<K> {
  readonly kind: K;
  readonly maxPerSource: number;
  grant(release: () => void): void;
  refuse(error: ProviderError): void;
}

const closedError = () => new ProviderError('UNAVAILABLE', 'The service is shutting down');

/**
 * Bounded concurrency with one bounded queue. Sources take turns, so a busy source cannot keep
 * another one waiting behind its backlog.
 */
export function createScheduler<K extends string>(options: SchedulerOptions<K>): Scheduler<K> {
  const free: Record<K, number> = { ...options.slots };
  const active = new Map<string, number>();
  // Insertion order is the turn order: a served source moves to the back.
  const queues = new Map<string, Waiter<K>[]>();
  let queued = 0;
  let held = 0;
  let refused = 0;
  let closed = false;
  let drained: (() => void)[] = [];

  const releaser = (providerId: string, kind: K): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      free[kind] += 1;
      held -= 1;
      const remaining = (active.get(providerId) ?? 1) - 1;
      if (remaining === 0) active.delete(providerId);
      else active.set(providerId, remaining);
      dispatch();
      if (held === 0) {
        for (const resolve of drained) resolve();
        drained = [];
      }
    };
  };

  function grantNext(): boolean {
    for (const [providerId, queue] of queues) {
      const running = active.get(providerId) ?? 0;
      const index = queue.findIndex((w) => free[w.kind] > 0 && running < w.maxPerSource);
      const [waiter] = index < 0 ? [] : queue.splice(index, 1);
      if (waiter === undefined) continue;
      queues.delete(providerId);
      if (queue.length > 0) queues.set(providerId, queue);
      queued -= 1;
      held += 1;
      free[waiter.kind] -= 1;
      active.set(providerId, running + 1);
      waiter.grant(releaser(providerId, waiter.kind));
      return true;
    }
    return false;
  }

  function dispatch(): void {
    while (grantNext());
  }

  function remove(providerId: string, waiter: Waiter<K>): boolean {
    const queue = queues.get(providerId);
    const index = queue?.indexOf(waiter) ?? -1;
    if (queue === undefined || index < 0) return false;
    queue.splice(index, 1);
    if (queue.length === 0) queues.delete(providerId);
    queued -= 1;
    return true;
  }

  return {
    acquire: ({ providerId, kind, maxPerSource, signal }) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(closedError());
          return;
        }
        if (signal.aborted) {
          reject(abortError(signal));
          return;
        }
        const onAbort = () => {
          if (remove(providerId, waiter)) reject(abortError(signal));
        };
        const waiter: Waiter<K> = {
          kind,
          maxPerSource,
          grant: (release) => {
            signal.removeEventListener('abort', onAbort);
            resolve(release);
          },
          refuse: (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        };
        const queue = queues.get(providerId) ?? [];
        queue.push(waiter);
        queues.set(providerId, queue);
        queued += 1;
        signal.addEventListener('abort', onAbort, { once: true });
        dispatch();
        // Only a request that has to wait counts against the queue.
        if (queued > options.queueSize && remove(providerId, waiter)) {
          refused += 1;
          waiter.refuse(new ProviderError('UNAVAILABLE', 'The request queue is full'));
        }
      }),
    stats: (providerId) => ({
      active: active.get(providerId) ?? 0,
      queued: queues.get(providerId)?.length ?? 0,
    }),
    load: () => {
      const usage = Object.entries<number>(options.slots).map(([kind, size]) => [
        kind,
        { used: size - free[kind as K], size },
      ]);
      const slots = Object.fromEntries(usage) as SchedulerLoad<K>['slots'];
      return { queued, queueSize: options.queueSize, refused, slots };
    },
    close: () => {
      closed = true;
      for (const queue of queues.values()) {
        for (const waiter of queue) waiter.refuse(closedError());
      }
      queues.clear();
      queued = 0;
    },
    idle: () =>
      held === 0
        ? Promise.resolve()
        : new Promise((resolve) => {
            drained.push(resolve);
          }),
  };
}
