import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const script = join(repository, 'scripts/check-dependencies.mjs');
const directory = mkdtempSync(join(tmpdir(), 'trickstarr-deps-'));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const check = (root: string) => spawnSync(process.execPath, [script, root], { encoding: 'utf8' });

describe('dependency policy', () => {
  it('holds for this repository', () => {
    expect(check(repository)).toMatchObject({ status: 0 });
  });

  it('rejects violations', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ scripts: { postinstall: 'x' } }),
      'pnpm-workspace.yaml': 'onlyBuiltDependencies: [evil]\n',
      'pnpm-lock.yaml': 'resolution: {tarball: https://evil.example/a.tgz}\n',
      'providers/bad/package.json': JSON.stringify({
        dependencies: { fastify: '5.0.0', zod: '^4.0.0' },
        peerDependencies: {},
      }),
      'packages/unknown/package.json': '{}',
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), content);
    }

    const result = check(directory);

    expect(result.status).toBe(1);
    for (const message of [
      'install script "postinstall"',
      '"fastify" is not allowed',
      '"zod" must use an exact version',
      '"peerDependencies" is not allowed',
      'package has no dependency policy',
      'run build scripts',
      'strictDepBuilds',
      'only registry packages',
    ]) {
      expect(result.stderr).toContain(message);
    }
  });
});
