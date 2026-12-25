import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createUiPages } from '../../src/api/ui/pages.js';
import { loadUiAssets } from '../../src/infrastructure/ui-assets.js';
import { basic, createApiHarness, KEY } from '../support/api.js';
import { PAGE, SCRIPT, uiDirectory } from '../support/ui.js';

const harness = createApiHarness();
const files = uiDirectory();
const start = (options: Parameters<typeof harness.start>[0] = {}) =>
  harness.start({ uiDirectory: files.directory, ...options });
afterEach(() => harness.stop());
afterAll(() => {
  harness.remove();
  files.remove();
});

const baseOf = (html: string) => /<base href="([^"]*)"/.exec(html)?.[1];

describe('pages of the web UI', () => {
  it.each([
    ['/ui/', './'],
    ['/ui/?x=/a/b', './'],
    ['/ui/providers', './'],
    ['/ui/index.html', './'],
    ['/ui/a/b', '../'],
    ['/ui/a/b/c/', '../../../'],
  ])('answers %s with the page and its base address', async (url, base) => {
    const { app } = await start();
    const response = await app.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toContain('page-of-the-ui');
    expect(baseOf(response.body)).toBe(base);
    // Whatever a proxy puts before the path, the base is the directory of the UI.
    const seen = new URL(base, `https://a.example/prefix${url}`).pathname;
    expect(seen).toBe('/prefix/ui/');
  });

  it('allows the page nothing but its own files', async () => {
    const { app } = await start();
    const { headers } = await app.inject('/ui/');
    const policy = String(headers['content-security-policy']);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("require-trusted-types-for 'script'");
    expect(policy).not.toMatch(/unsafe|https?:|\*|data:/);
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
  });

  it('serves files with their type, forever if they are named after their content', async () => {
    const { app } = await start();
    const script = await app.inject('/ui/assets/index-abc.js');
    expect(script.body).toBe(SCRIPT);
    expect(script.headers).toMatchObject({
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      vary: 'accept-encoding',
    });
    const icon = await app.inject('/ui/favicon.svg');
    expect(icon.headers['content-type']).toBe('image/svg+xml');
    expect(icon.headers['cache-control']).toBe('no-store');
  });

  it('compresses for those who ask, where that helps', async () => {
    const { app } = await start();
    const load = (url: string, encoding: string) =>
      app.inject({ url, headers: { 'accept-encoding': encoding } });
    const compressed = await load('/ui/assets/index-abc.js', 'br, gzip;q=0.8');
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(compressed.rawPayload).toString()).toBe(SCRIPT);
    for (const encoding of ['identity', 'gzip;q=0', 'gzip;q=0.0, br']) {
      const plain = await load('/ui/assets/index-abc.js', encoding);
      expect(plain.headers['content-encoding'], encoding).toBeUndefined();
    }
    const small = await load('/ui/assets/index-abc.css', 'gzip');
    expect(small.headers['content-encoding']).toBeUndefined();
  });

  it.each([
    '/ui/assets/missing.js',
    '/ui/.vite/license.md',
    '/ui/%2e%2e/package.json',
    '/ui/..%2f..%2fpackage.json',
    '/ui/assets/..%2findex.js',
  ])('has no file %s', async (url) => {
    const { app } = await start();
    const response = await app.inject(url);
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('only reads', async () => {
    const { app } = await start();
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      expect((await app.inject({ method, url: '/ui/' })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: 'HEAD', url: '/ui/' })).statusCode).toBe(200);
  });

  it('is where the root leads to, with a relative address', async () => {
    const { app } = await start();
    for (const url of ['/', '/ui']) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('ui/');
    }
  });
});

describe('other interfaces', () => {
  // Each with a valid credential, so that nothing but the route decides.
  it.each([
    ['/healthz', {}, 200],
    ['/readyz', {}, 200],
    // Not implemented yet, but reserved.
    ['/metrics', KEY, 404],
    ['/api', KEY, 404],
    ['/api/v1/unknown', KEY, 404],
    ['/admin', basic(), 404],
    ['/admin/unknown', basic(), 404],
    ['/torznab', KEY, 404],
    ['/torznab/unknown', KEY, 404],
    ['/openapi.json', basic(), 200],
    ['/docs/unknown', basic(), 404],
    ['/unknown', {}, 404],
    ['/uix', {}, 404],
    ['/api/ui/', KEY, 404],
  ])('answers %s itself', async (url, headers, status) => {
    const withUi = await start();
    const without = await harness.start();
    const response = await withUi.app.inject({ url, headers });
    expect(response.statusCode).toBe(status);
    expect(response.body).not.toContain('page-of-the-ui');
    // Exactly as without a web UI.
    const reference = await without.app.inject({ url, headers });
    expect(response.statusCode).toBe(reference.statusCode);
    expect(response.headers['content-type']).toBe(reference.headers['content-type']);
  });

  it('works without a web UI, and says that it is missing', async () => {
    const { app, logs, get } = await harness.start();
    expect(logs.text()).toContain('the web UI is not built');
    for (const url of ['/', '/ui', '/ui/', '/ui/api/session']) {
      expect((await app.inject(url)).statusCode).toBe(404);
    }
    expect((await get('/api/v1/providers')).statusCode).toBe(200);
  });
});

describe('files of the web UI', () => {
  it('skips records of the build', () => {
    const assets = loadUiAssets(files.directory);
    expect(assets?.find('.vite/license.md')).toBeUndefined();
    expect(assets?.find('index.html')?.body.toString()).toBe(PAGE);
    expect(assets?.find('__proto__')).toBeUndefined();
  });

  it('is undefined without a page', () => {
    expect(loadUiAssets('/nowhere')).toBeUndefined();
  });

  it('refuses types it does not know', () => {
    const unknown = uiDirectory({ 'tool.exe': 'x' });
    try {
      expect(() => loadUiAssets(unknown.directory)).toThrow('unknown type');
    } finally {
      unknown.remove();
    }
  });

  it('refuses a page that could not find its files', () => {
    expect(() => createUiPages({ find: () => undefined })).toThrow('no index.html');
    const page = { body: Buffer.from('<p>'), contentType: 'text/html', immutable: false };
    expect(() => createUiPages({ find: () => page })).toThrow('no base address');
  });
});
