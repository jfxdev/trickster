import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication, staticProviderLoader } from '@trickstarr/server';
import { expect, it } from 'vitest';
import { captureLogs, ENV } from '../support/env.js';
import { sampleProvider } from '../support/sample-provider.js';

/** Everything that can be reached from `root` through properties, prototypes, maps and sets. */
function reachable(root: object): Set<unknown> {
  const seen = new Set<unknown>();
  const waiting: unknown[] = [root];
  while (waiting.length > 0) {
    const value = waiting.pop();
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    waiting.push(Object.getPrototypeOf(value));
    for (const key of Reflect.ownKeys(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      waiting.push(...(Object.values(property ?? {}) as unknown[]));
    }
    if (value instanceof Map) waiting.push(...value.keys(), ...value.values());
    if (value instanceof Set) waiting.push(...value);
  }
  return seen;
}

it('the application holds no provider that anybody could call directly', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'trickstarr-reach-'));
  const file = join(directory, 'trickstarr.yaml');
  writeFileSync(file, 'version: 1\nproviders: { sample: { enabled: true } }\n');
  const provider = sampleProvider();
  const application = await createApplication({
    env: { ...ENV, TRICKSTARR_CONFIG_FILE: file },
    loader: staticProviderLoader([provider]),
    scrapers: { create: () => ({}) as never },
    logDestination: captureLogs().destination,
  });
  try {
    const { registry, calls } = application;
    // With what its functions return.
    const found = reachable([
      application,
      registry.list(),
      calls.providers(),
      application.sources(),
    ]);
    // The search does look into all of that.
    expect(found.has(calls)).toBe(true);
    expect(found.has(registry.list()[0]?.manifest)).toBe(true);
    const code = (Object.values(provider) as unknown[]).filter(
      (value) => typeof value === 'function',
    );
    expect(code).toHaveLength(3);
    expect([provider, ...code].filter((value) => found.has(value))).toEqual([]);
    // Nor the executor, which has no limits of its own.
    expect(
      [...found].filter((value) => typeof (value as { drain?: unknown }).drain === 'function'),
    ).toEqual([]);
  } finally {
    await application.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
