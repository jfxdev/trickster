import { SOURCE_HEALTH } from '@trickstarr/sdk';
import type { ProviderStatus } from '../execution/provider-executor.js';
import type { SourceStatus } from '../network/governor.js';
import type { SchedulerLoad } from '../network/scheduler.js';
import { BREAKER_STATES } from '../network/source-state.js';
import type { ProcessStats } from '../ports.js';
import { gauge, total, type MetricFamily, type Sample } from './families.js';
import type { MetricsRecorder } from './recorder.js';

export interface CacheUsage {
  readonly entries: number;
  readonly bytes: number;
  /** Values dropped to make room, as opposed to expired ones. */
  readonly evictions: number;
}

export interface ServiceMetricsOptions {
  readonly recorder: Pick<MetricsRecorder, 'families'>;
  readonly version: string;
  readonly isReady: () => boolean;
  readonly providers: () => readonly ProviderStatus[];
  readonly sources: () => readonly SourceStatus[];
  /** Limited concurrency by name, such as `sources`. */
  readonly queues: () => Readonly<Record<string, SchedulerLoad>>;
  /** Memory caches by name. */
  readonly caches: () => Readonly<Record<string, CacheUsage>>;
  readonly process: ProcessStats;
}

export interface ServiceMetrics {
  /** Everything there is to publish. Asks no provider and no source. */
  collect(): readonly MetricFamily[];
}

const one = (value: number): readonly Sample[] => [{ labels: {}, value }];

/** One series for each possible state, of which one is 1, so that a state that ends is seen to end. */
const states = (provider: string, label: string, all: readonly string[], current: string) =>
  all.map((state) => ({
    labels: { provider, [label]: state },
    value: state === current ? 1 : 0,
  }));

/** Adds the present state to what has been counted. */
export function createServiceMetrics(options: ServiceMetricsOptions): ServiceMetrics {
  const { recorder, version, isReady, providers, sources, queues, caches } = options;

  function present(): readonly MetricFamily[] {
    const queued = Object.entries(queues());
    const slots = queued.flatMap(([queue, load]) =>
      Object.entries(load.slots).map(([slot, usage]) => ({ labels: { queue, slot }, ...usage })),
    );
    const cached = Object.entries(caches()).map(([cache, usage]) => ({ labels: { cache }, usage }));
    const listed = sources();
    return [
      gauge('trickstarr_build_info', 'Version of the server', [{ labels: { version }, value: 1 }]),
      gauge('trickstarr_ready', 'Whether the service accepts work', one(isReady() ? 1 : 0)),
      gauge(
        'trickstarr_provider_calls_running',
        'Calls whose outcome is awaited, and calls given up whose code has not returned',
        providers().flatMap(({ manifest: { id: provider }, active, abandoned }) => [
          { labels: { provider, state: 'active' }, value: active },
          { labels: { provider, state: 'abandoned' }, value: abandoned },
        ]),
      ),
      gauge(
        'trickstarr_source_health',
        'Operational state of a source. The present one is 1',
        listed.flatMap(({ providerId, health }) =>
          states(providerId, 'health', SOURCE_HEALTH, health),
        ),
      ),
      gauge(
        'trickstarr_source_breaker',
        'State of the circuit breaker of a source. The present one is 1',
        listed.flatMap(({ providerId, breaker }) =>
          states(providerId, 'state', BREAKER_STATES, breaker),
        ),
      ),
      gauge(
        'trickstarr_source_cooldown_seconds',
        'Time until a suspended source is tried again',
        listed.map(({ providerId: provider, retryAfterMs }) => ({
          labels: { provider },
          value: (retryAfterMs ?? 0) / 1000,
        })),
      ),
      gauge(
        'trickstarr_queue_length',
        'Work waiting for a slot',
        queued.map(([queue, load]) => ({ labels: { queue }, value: load.queued })),
      ),
      gauge(
        'trickstarr_queue_limit',
        'Work that may wait for a slot',
        queued.map(([queue, load]) => ({ labels: { queue }, value: load.queueSize })),
      ),
      total(
        'trickstarr_queue_refused_total',
        'Work refused because the queue was full',
        queued.map(([queue, load]) => ({ labels: { queue }, value: load.refused })),
      ),
      gauge(
        'trickstarr_slots_used',
        'Slots in use',
        slots.map(({ labels, used }) => ({ labels, value: used })),
      ),
      gauge(
        'trickstarr_slots_limit',
        'Slots there are',
        slots.map(({ labels, size }) => ({ labels, value: size })),
      ),
      gauge(
        'trickstarr_cache_entries',
        'Values in a memory cache',
        cached.map(({ labels, usage }) => ({ labels, value: usage.entries })),
      ),
      gauge(
        'trickstarr_cache_bytes',
        'Estimated size of a memory cache',
        cached.map(({ labels, usage }) => ({ labels, value: usage.bytes })),
      ),
      total(
        'trickstarr_cache_evictions_total',
        'Values dropped from a memory cache to make room',
        cached.map(({ labels, usage }) => ({ labels, value: usage.evictions })),
      ),
    ];
  }

  // These names are those that dashboards for Prometheus expect.
  function ofProcess(): readonly MetricFamily[] {
    const { cpuSeconds, residentBytes, heapUsedBytes, startedAt } = options.process.read();
    return [
      total('process_cpu_seconds_total', 'CPU time of the server without the browser', [
        ...one(cpuSeconds),
      ]),
      gauge(
        'process_resident_memory_bytes',
        'Resident memory of the server without the browser',
        one(residentBytes),
      ),
      gauge('process_start_time_seconds', 'When the process started', one(startedAt / 1000)),
      gauge('nodejs_heap_size_used_bytes', 'Used heap', one(heapUsedBytes)),
    ];
  }

  return Object.freeze({
    collect: () => [...present(), ...recorder.families(), ...ofProcess()],
  });
}
