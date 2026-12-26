import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureScraper } from '@trickstarr/provider-testing';
import * as server from '@trickstarr/server';
import { build } from 'esbuild';
import { afterAll, describe, it } from 'vitest';
import { createWorld, STEPS } from '../support/external-acceptance.mjs';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** Like an author's own build, but against the SDK sources, and with a manifest that is not on disk. */
async function bundle(changes: Readonly<Record<string, string>>) {
  const original = readFileSync(path('../external-consumer/manifest.json'), 'utf8');
  const manifest = JSON.stringify({ ...(JSON.parse(original) as object), ...changes });
  const { outputFiles } = await build({
    entryPoints: [path('../external-consumer/plugin.ts')],
    alias: { '@trickstarr/sdk': path('../../packages/sdk/src/index.ts') },
    plugins: [
      {
        name: 'manifest',
        setup: (bundler) => {
          bundler.onLoad({ filter: /external-consumer[\\/]manifest\.json$/ }, () => ({
            contents: manifest,
            loader: 'json',
          }));
        },
      },
    ],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const [output] = outputFiles;
  if (output === undefined) throw new Error('esbuild wrote nothing');
  return { manifest, artifact: output.contents };
}

// Each step needs the ones before it, so the first failure is the one to look at.
describe('the life of an external provider', () => {
  const world = createWorld({
    server,
    createFixtureScraper,
    build: bundle,
    directory: realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-acceptance-'))),
  });
  afterAll(() => {
    world.dispose();
  });

  it.each(STEPS)('%s', async (_name, run) => {
    await run(world);
  });
});
