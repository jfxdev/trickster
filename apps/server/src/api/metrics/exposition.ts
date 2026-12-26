import type { Labels, MetricFamily } from '../../application/metrics/families.js';

/** The text format of Prometheus. */
export const EXPOSITION_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const escape = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');

function series(name: string, labels: Labels, value: number): string {
  const pairs = Object.entries(labels).map(
    ([label, text]) => `${label}="${escape(text).replaceAll('"', '\\"')}"`,
  );
  return `${name}${pairs.length === 0 ? '' : `{${pairs.join(',')}}`} ${String(value)}`;
}

function linesOf(family: MetricFamily): readonly string[] {
  const { name, samples } = family;
  if (family.type !== 'histogram') {
    return family.samples.map(({ labels, value }) => series(name, labels, value));
  }
  return (samples as typeof family.samples).flatMap(({ labels, buckets, count, sum }) => [
    ...buckets.map((bucket) =>
      series(`${name}_bucket`, { ...labels, le: String(bucket.upTo) }, bucket.count),
    ),
    series(`${name}_bucket`, { ...labels, le: '+Inf' }, count),
    series(`${name}_sum`, labels, sum),
    series(`${name}_count`, labels, count),
  ]);
}

/** Leaves out metrics without any series. */
export function writeExposition(families: readonly MetricFamily[]): string {
  return families
    .filter(({ samples }) => samples.length > 0)
    .flatMap((family) => [
      `# HELP ${family.name} ${escape(family.help)}`,
      `# TYPE ${family.name} ${family.type}`,
      ...linesOf(family),
    ])
    .map((line) => `${line}\n`)
    .join('');
}
