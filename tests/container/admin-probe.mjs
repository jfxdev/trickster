// Runs inside the container, from standard input, in the place of an operator's reverse proxy. Takes a plugin through
// its life with the administrative API and prints one line of JSON.
// PROBE_PHASE: `install` before a restart, `use` after it. PROBE_ARCHIVE: the plugin, in Base64.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const {
  TRICKSTARR_PASSWORD: password,
  TRICKSTARR_API_KEY: apiKey,
  PROBE_PHASE: phase,
} = process.env;
const archive = Buffer.from(process.env.PROBE_ARCHIVE, 'base64');
const digest = createHash('sha256').update(archive).digest('hex');

const basic = (secret) => ({
  authorization: `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}`,
});
const https = { 'x-forwarded-proto': 'https' };
const csrf = { 'x-trickstarr-csrf': '1' };
const operator = { ...basic(password), ...csrf, ...https };

async function call(method, path, { headers = operator, json, body } = {}) {
  const response = await fetch(`http://127.0.0.1:8080${path}`, {
    method,
    headers: {
      ...headers,
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      ...(body === undefined ? {} : { 'content-type': 'application/gzip' }),
    },
    body: json === undefined ? body : JSON.stringify(json),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const result = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, code: result?.error?.code, result };
}
const refused = async (status, code, ...request) => {
  const response = await call(...request);
  assert.deepEqual([response.status, response.code], [status, code], request.join(' '));
};
const done = async (...request) => {
  const { status, result } = await call(...request);
  assert.equal(status, 200, `${request[0]} ${request[1]}: ${JSON.stringify(result)}`);
  return result;
};

const plugins = '/admin/v1/plugins';
const upload = (sha256) =>
  `/admin/v1/plugin-installations/upload?trusted=true&archiveDigest=${sha256}`;

if (phase === 'install') {
  // The default: no operator without TLS, however good the password is.
  const plain = { headers: { ...basic(password), ...csrf } };
  await refused(403, 'TLS_REQUIRED', 'GET', plugins, plain);
  await refused(403, 'TLS_REQUIRED', 'GET', '/docs', plain);
  await refused(403, 'TLS_REQUIRED', 'POST', '/ui/api/session', {
    headers: {},
    json: { password },
  });
  await refused(401, 'UNAUTHORIZED', 'GET', plugins, {
    headers: { ...https, 'x-api-key': apiKey },
  });
  await refused(401, 'UNAUTHORIZED', 'GET', plugins, { headers: { ...https, ...basic(apiKey) } });
  await refused(403, 'FORBIDDEN', 'POST', `${plugins}/smoke/enable`, {
    headers: { ...basic(password), ...https },
  });

  const preview = await done('POST', '/admin/v1/plugin-previews/upload', { body: archive });
  assert.equal(preview.approval.archiveDigest, digest);
  assert.equal(preview.publisher.identity, 'unverified');
  await refused(422, 'DIGEST_MISMATCH', 'POST', upload('0'.repeat(64)), { body: archive });
  assert.deepEqual((await done('GET', plugins)).plugins, []);

  const { state } = await done('POST', upload(digest), { body: archive });
  assert.equal(state.plugins[0].state, 'disabled');
  const enabled = await done('POST', `${plugins}/smoke/enable`);
  assert.equal(enabled.restartRequired, true);
  assert.equal(enabled.plugins[0].state, 'activation-pending');
} else {
  const state = await done('GET', plugins);
  assert.equal(state.restartRequired, false);
  assert.equal(state.plugins[0].state, 'active');
  const { providers } = await done('GET', '/api/v1/providers', {
    headers: { 'x-api-key': apiKey },
  });
  assert.deepEqual(
    providers.map(({ id }) => id),
    ['smoke'],
  );
  const disabled = await done('POST', `${plugins}/smoke/disable`);
  assert.equal(disabled.restartRequired, true);
  await done('DELETE', `${plugins}/smoke`);
  const { plugins: left, removed } = await done('GET', plugins);
  assert.deepEqual([left, removed.map(({ id }) => id)], [[], ['smoke']]);
}
console.log(JSON.stringify({ phase, ok: true }));
