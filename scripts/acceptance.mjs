/**
 * Accepts an image: runs it as `docker/compose.yaml` does and takes it through what an operator will do with it, with
 * synthetic providers that are built outside the workspace. After `pnpm build`, and with a Docker daemon here:
 *
 *   node scripts/acceptance.mjs <image> [evidence.json] [group …]
 *
 * Needs openssl, about 6 GB of memory, and from the internet only the npm registry and pinned images: nginx, Caddy,
 * Redis, Prometheus, Playwright, Prowlarr, Sonarr and Radarr. ACCEPTANCE_JOBS=1 runs one group at a time, and
 * ACCEPTANCE_KEEP=true leaves the containers for a look.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareProvider } from '../tests/acceptance/plugins.mjs';
import { createWorld, docker } from '../tests/acceptance/world.mjs';

/** Worlds at once. Each has a server of up to 2 GiB. */
const AT_ONCE = Number(process.env.ACCEPTANCE_JOBS ?? 2);
const GROUPS = readdirSync(new URL('../tests/acceptance/groups', import.meta.url))
  .map((file) => file.replace('.mjs', ''))
  .sort();

async function runGroup(name, image, project, output) {
  const { default: group } = await import(`../tests/acceptance/groups/${name}.mjs`);
  const checks = [];
  const world = await createWorld({ image, name, index: 10 + GROUPS.indexOf(name) });
  const check = async (title, work) => {
    const started = performance.now();
    try {
      const detail = await work();
      checks.push({ name: title, passed: true, ...(detail === undefined ? {} : { detail }) });
      const ms = Math.round(performance.now() - started);
      console.log(
        `ok     ${name}: ${title} (${ms} ms) ${detail === undefined ? '' : JSON.stringify(detail)}`,
      );
    } catch (error) {
      checks.push({ name: title, passed: false, detail: error.message.slice(0, 2000) });
      console.log(`FAILED ${name}: ${title}\n${error.stack}`);
    }
  };
  try {
    await world.startOutside();
    await group({ world, check, project });
  } catch (error) {
    checks.push({ name: 'runs to its end', passed: false, detail: error.message.slice(0, 2000) });
    console.log(`FAILED ${name}: ended early\n${error.stack}\n${world.logs().slice(-3000)}`);
  } finally {
    if (process.env.ACCEPTANCE_KEEP !== 'true') world.close();
  }
  writeFileSync(output, JSON.stringify(checks));
}

async function main() {
  const [image, ...rest] = process.argv.slice(2);
  assert.ok(image, 'Usage: acceptance.mjs <image> [evidence.json] [group …]');
  assert.ok(Number.isInteger(AT_ONCE) && AT_ONCE > 0, 'ACCEPTANCE_JOBS must be a positive integer');
  const file = rest[0]?.endsWith('.json') ? rest.shift() : undefined;
  const wanted = rest.length === 0 ? GROUPS : rest;
  for (const name of wanted) assert.ok(GROUPS.includes(name), `no group "${name}": ${GROUPS}`);
  const [{ Id: imageId, Config: config }] = JSON.parse(docker(['image', 'inspect', image]).stdout);
  const work = mkdtempSync(join(tmpdir(), 'trickstarr-acceptance-'));
  const groups = {};
  try {
    const project = join(work, 'provider');
    prepareProvider(project);
    const queue = [...wanted];
    const worker = async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const output = join(work, `${name}.json`);
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
          stdio: 'inherit',
          env: { ...process.env, ACCEPTANCE_GROUP: JSON.stringify([name, image, project, output]) },
        });
        await new Promise((resolve) => child.on('close', resolve));
        try {
          groups[name] = JSON.parse(readFileSync(output, 'utf8'));
        } catch {
          groups[name] = [{ name: 'runs to its end', passed: false }];
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const all = Object.values(groups).flat();
  const failed = all.filter(({ passed }) => !passed).length;
  if (file !== undefined) {
    const ordered = Object.fromEntries(wanted.map((name) => [name, groups[name]]));
    const evidence = {
      revision: config.Labels['org.opencontainers.image.revision'],
      imageId,
      docker: docker(['version', '--format', '{{.Server.Version}}']).stdout,
      groups: ordered,
    };
    writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  console.log(`\n${all.length - failed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (process.env.ACCEPTANCE_GROUP === undefined) await main();
else await runGroup(...JSON.parse(process.env.ACCEPTANCE_GROUP));
