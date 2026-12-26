/** Dimensions of a series. Only values from small, fixed sets, and the IDs of registered providers. */
export type Labels = Readonly<Record<string, string>>;

export interface Sample {
  readonly labels: Labels;
  readonly value: number;
}

export interface HistogramSample {
  readonly labels: Labels;
  /** Observations up to each bound, including those of lower bounds. */
  readonly buckets: readonly { readonly upTo: number; readonly count: number }[];
  readonly count: number;
  readonly sum: number;
}

interface Described {
  readonly name: string;
  readonly help: string;
}

/** One metric with all its series, independent of the format in which it is published. */
export type MetricFamily =
  | (Described & { readonly type: 'counter' | 'gauge'; readonly samples: readonly Sample[] })
  | (Described & { readonly type: 'histogram'; readonly samples: readonly HistogramSample[] });

const keyOf = (labels: Labels) => JSON.stringify(labels);

/** Without labels it starts at zero, so that a rate can be computed from the first scrape on. */
export function createCounter(name: string, help: string, startAtZero = false) {
  const series = new Map<string, { readonly labels: Labels; value: number }>();
  const add = (labels: Labels = {}, by = 1): void => {
    const key = keyOf(labels);
    const entry = series.get(key);
    if (entry === undefined) series.set(key, { labels, value: by });
    else entry.value += by;
  };
  if (startAtZero) add({}, 0);
  return {
    add,
    family: (): MetricFamily => ({
      name,
      help,
      type: 'counter',
      samples: [...series.values()].map(({ labels, value }) => ({ labels, value })),
    }),
  };
}

/** Durations in seconds, from milliseconds. */
export function createDurations(name: string, help: string, bounds: readonly number[]) {
  const series = new Map<
    string,
    { readonly labels: Labels; readonly counts: number[]; count: number; sum: number }
  >();
  return {
    observe: (labels: Labels, milliseconds: number): void => {
      const key = keyOf(labels);
      let entry = series.get(key);
      if (entry === undefined) {
        entry = { labels, counts: bounds.map(() => 0), count: 0, sum: 0 };
        series.set(key, entry);
      }
      // The clock of the system may be set back meanwhile, but a sum must not shrink.
      const seconds = Math.max(0, milliseconds) / 1000;
      const index = bounds.findIndex((bound) => seconds <= bound);
      if (index >= 0) entry.counts[index] = (entry.counts[index] ?? 0) + 1;
      entry.count += 1;
      entry.sum += seconds;
    },
    family: (): MetricFamily => ({
      name,
      help,
      type: 'histogram',
      samples: [...series.values()].map(({ labels, counts, count, sum }) => {
        let total = 0;
        const buckets = bounds.map((upTo, index) => {
          total += counts[index] ?? 0;
          return { upTo, count: total };
        });
        return { labels, buckets, count, sum };
      }),
    }),
  };
}

export const gauge = (name: string, help: string, samples: readonly Sample[]): MetricFamily => ({
  name,
  help,
  type: 'gauge',
  samples,
});

/** A total that something else keeps. */
export const total = (name: string, help: string, samples: readonly Sample[]): MetricFamily => ({
  name,
  help,
  type: 'counter',
  samples,
});
