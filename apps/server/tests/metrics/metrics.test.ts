import { describe, expect, it } from 'vitest';
import { writeExposition } from '../../src/api/metrics/exposition.js';
import { createCounter, createDurations, gauge } from '../../src/application/metrics/families.js';
import { createMetricsRecorder } from '../../src/application/metrics/recorder.js';

describe('metric families', () => {
  it('writes counters and gauges in the format of Prometheus', () => {
    const counter = createCounter('calls_total', 'Calls\nof \\ things');
    counter.add({ provider: 'a', outcome: 'ok' });
    counter.add({ provider: 'a', outcome: 'ok' }, 2);
    counter.add({ provider: 'b"\\\n', outcome: 'ok' });
    const zero = createCounter('zero_total', 'Zero', true);
    const empty = createCounter('empty_total', 'Empty');
    const present = gauge('ready', 'Ready', [{ labels: {}, value: 1 }]);
    expect(writeExposition([counter.family(), zero.family(), empty.family(), present])).toBe(
      [
        '# HELP calls_total Calls\\nof \\\\ things',
        '# TYPE calls_total counter',
        'calls_total{provider="a",outcome="ok"} 3',
        'calls_total{provider="b\\"\\\\\\n",outcome="ok"} 1',
        '# HELP zero_total Zero',
        '# TYPE zero_total counter',
        'zero_total 0',
        '# HELP ready Ready',
        '# TYPE ready gauge',
        'ready 1',
        '',
      ].join('\n'),
    );
  });

  it('writes cumulative histograms in seconds', () => {
    const durations = createDurations('time_seconds', 'Time', [0.1, 1]);
    for (const milliseconds of [100, 500, 5000, -50]) durations.observe({ op: 'x' }, milliseconds);
    expect(writeExposition([durations.family()]).split('\n').slice(2)).toEqual([
      'time_seconds_bucket{op="x",le="0.1"} 2',
      'time_seconds_bucket{op="x",le="1"} 3',
      'time_seconds_bucket{op="x",le="+Inf"} 4',
      'time_seconds_sum{op="x"} 5.6',
      'time_seconds_count{op="x"} 4',
      '',
    ]);
  });
});

describe('metrics recorder', () => {
  it('counts events that need rare circumstances', () => {
    const recorder = createMetricsRecorder();
    recorder.record({ type: 'refused-search', reason: 'overloaded' });
    recorder.record({ type: 'truncated', providerId: 'a', reason: 'depth-limit' });
    recorder.record({ type: 'shared-cache-unavailable' });
    recorder.record({
      type: 'resolution',
      outcome: 'verified',
      coalesced: true,
      durationMs: 5,
    });
    const text = writeExposition(recorder.families());
    for (const line of [
      'trickstarr_searches_refused_total{reason="overloaded"} 1',
      'trickstarr_provider_truncated_total{provider="a",reason="depth-limit"} 1',
      'trickstarr_shared_cache_unavailable_total 1',
      'trickstarr_resolutions_total{outcome="verified"} 1',
      'trickstarr_resolutions_coalesced_total 1',
    ]) {
      expect(text.split('\n')).toContain(line);
    }
  });
});
