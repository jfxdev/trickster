import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { API_KEY, PASSWORD } from '../../../tests/support/env.js';
import { basic, createApiHarness } from './support/api.js';
import { login, uiDirectory } from './support/ui.js';

interface Credentials {
  readonly password: string;
  readonly apiKey: string;
}

const OLD: Credentials = { password: PASSWORD, apiKey: API_KEY };
const NEW: Credentials = {
  password: 'an entirely different phrase',
  apiKey: '7a1c5e9b3d8f2460b4c6d8e0f1a3957c',
};
const ALL = [OLD.password, OLD.apiKey, NEW.password, NEW.apiKey];

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-rotation-'));
const ui = uiDirectory();
const harness = createApiHarness();
afterEach(harness.stop);
afterAll(() => {
  harness.remove();
  ui.remove();
  rmSync(directory, { recursive: true, force: true });
});

const inVariables = ({ password, apiKey }: Credentials): NodeJS.ProcessEnv => ({
  TRICKSTARR_PASSWORD: password,
  TRICKSTARR_API_KEY: apiKey,
});

/** The same paths every time, as with Docker secrets: only the content changes. */
function inFiles({ password, apiKey }: Credentials): NodeJS.ProcessEnv {
  const files = { password: join(directory, 'password'), apiKey: join(directory, 'api_key') };
  writeFileSync(files.password, `${password}\n`);
  writeFileSync(files.apiKey, `${apiKey}\n`);
  return {
    TRICKSTARR_PASSWORD: '',
    TRICKSTARR_API_KEY: '',
    TRICKSTARR_PASSWORD_FILE: files.password,
    TRICKSTARR_API_KEY_FILE: files.apiKey,
  };
}

async function start(env: NodeJS.ProcessEnv) {
  const { app, get, logs } = await harness.start({ env, uiDirectory: ui.directory });
  return {
    logs,
    app,
    asApiKey: async (secret: string) =>
      (await get('/api/v1/providers', { 'x-api-key': secret })).statusCode,
    /** Both ways in for the operator: HTTP Basic and the sign-in of the web UI. */
    asPassword: async (secret: string) => [
      (await get('/openapi.json', basic(secret))).statusCode,
      (await login(app, secret)).statusCode,
    ],
  };
}

describe.each([
  ['environment variables', inVariables],
  ['files', inFiles],
])('rotating the secrets in %s', (_name, supply) => {
  it('takes effect with a restart, for both and without mixing them up', async () => {
    const before = await start(supply(OLD));
    expect(await before.asApiKey(OLD.apiKey)).toBe(200);
    expect(await before.asPassword(OLD.password)).toEqual([200, 200]);
    expect(await before.asApiKey(NEW.apiKey)).toBe(401);
    expect(await before.asPassword(NEW.password)).toEqual([401, 401]);

    const env = supply(NEW);
    // Not before the restart, even if the file has changed already.
    expect(await before.asApiKey(OLD.apiKey)).toBe(200);
    expect(await before.asApiKey(NEW.apiKey)).toBe(401);
    await harness.stop();

    const after = await start(env);
    expect(await after.asApiKey(NEW.apiKey)).toBe(200);
    expect(await after.asPassword(NEW.password)).toEqual([200, 200]);
    for (const secret of [OLD.apiKey, OLD.password, NEW.password]) {
      expect(await after.asApiKey(secret)).toBe(401);
    }
    for (const secret of [OLD.password, OLD.apiKey, NEW.apiKey]) {
      expect(await after.asPassword(secret)).toEqual([401, 401]);
    }

    for (const { logs } of [before, after]) {
      expect(logs.lines.length).toBeGreaterThan(0);
      for (const secret of ALL) expect(logs.text()).not.toContain(secret);
    }
  });

  it('can change one and keep the other', async () => {
    await start(supply(OLD));
    await harness.stop();
    const { asApiKey, asPassword } = await start(supply({ ...OLD, apiKey: NEW.apiKey }));
    expect(await asApiKey(NEW.apiKey)).toBe(200);
    expect(await asApiKey(OLD.apiKey)).toBe(401);
    expect(await asPassword(OLD.password)).toEqual([200, 200]);
  });

  it('ends the sessions of the web UI', async () => {
    const before = await start(supply(OLD));
    const signIn = await login(before.app, OLD.password);
    const [cookie = ''] = String(signIn.headers['set-cookie']).split(';');
    const status = { url: '/ui/api/status', headers: { cookie } };
    expect((await before.app.inject(status)).statusCode).toBe(200);
    await harness.stop();
    const after = await start(supply(NEW));
    expect((await after.app.inject(status)).statusCode).toBe(401);
  });
});
