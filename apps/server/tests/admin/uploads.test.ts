import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ARCHIVE_BYTES } from '../../src/application/plugins/acquisition/limits.js';
import type { ApiErrorBody, PluginPreviewDto } from '../../src/contract.js';
import { createAdminHarness, GZIP } from '../support/admin.js';
import { pluginArchive, sha256Of } from '../support/archive.js';

// Over real connections, because what matters here is what happens to them.

const harness = createAdminHarness();
afterEach(() => harness.reset());
afterAll(() => {
  harness.remove();
});

async function listen() {
  const started = await harness.start();
  const address = await started.application.start();
  /** Opens an upload that the test feeds. */
  const open = (path: string, headers: Record<string, string> = {}) => {
    const upload = request(`${address}${started.root}${path}`, {
      method: 'POST',
      headers: { ...started.write, ...GZIP, ...headers },
    });
    const answer = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      upload.on('error', reject);
      upload.on('response', (response: IncomingMessage) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() });
        });
      });
    });
    return { upload, answer };
  };
  return { ...started, address, open };
}
const codeIn = (body: string) => (JSON.parse(body) as ApiErrorBody).error.code;

/** Sends pieces as fast as the server takes them, also after it has answered. */
async function pour(upload: ClientRequest, total: number): Promise<void> {
  const piece = Buffer.alloc(256 * 1024, 1);
  const isPending = () => upload.writableLength > 0 && !upload.destroyed;
  for (let sent = 0; sent < total && !upload.destroyed; sent += piece.length) {
    upload.write(piece);
    // A client of Node.js emits no `drain` once it has the answer.
    while (isPending()) await sleep(1);
  }
  upload.end();
}

describe('an upload', () => {
  it('may arrive in pieces, without its length', async () => {
    const { open } = await listen();
    const archive = pluginArchive();
    const { upload, answer } = open('/plugin-previews/upload');
    for (let at = 0; at < archive.length; at += 100) upload.write(archive.subarray(at, at + 100));
    upload.end();
    const { status, body } = await answer;
    expect(status).toBe(200);
    expect((JSON.parse(body) as PluginPreviewDto).integrity.sha256).toBe(sha256Of(archive));
  });

  it('that says it is too large is refused at once', async () => {
    const { open } = await listen();
    const { upload, answer } = open('/plugin-previews/upload', {
      'content-length': String(MAX_ARCHIVE_BYTES + 1),
    });
    upload.write('x');
    const { status, body } = await answer;
    expect([status, codeIn(body)]).toEqual([413, 'TOO_LARGE']);
    upload.destroy();
  });

  it('that turns out to be too large gets its answer, and the server goes on', async () => {
    const { open, state } = await listen();
    const { upload, answer } = open(
      '/plugin-installations/upload?trusted=true&archiveDigest=' + 'a'.repeat(64),
    );
    const [{ status, body }] = await Promise.all([
      answer,
      pour(upload, MAX_ARCHIVE_BYTES + 4 * 1024 * 1024),
    ]);
    expect([status, codeIn(body)]).toEqual([413, 'TOO_LARGE']);
    expect((await state()).plugins).toEqual([]);
  });

  it('that ends in the middle is given up, and leaves its place to others', async () => {
    const { open, upload: send, logs } = await listen();
    // As many as there are places.
    for (const { upload, answer } of [1, 2].map(() => open('/plugin-previews/upload'))) {
      upload.write(pluginArchive().subarray(0, 50));
      const gone = expect(answer).rejects.toThrow();
      await sleep(50);
      upload.destroy();
      await gone;
    }
    await expect.poll(() => logs.text().match(/plugin acquisition failed/g)?.length).toBe(2);
    expect((await send('/plugin-previews/upload', pluginArchive())).statusCode).toBe(200);
  });

  it('is not read before the operator is known', async () => {
    const { open } = await listen();
    const { upload, answer } = open('/plugin-previews/upload', { authorization: 'Basic eDp5' });
    upload.write('x');
    expect((await answer).status).toBe(401);
    upload.destroy();
  });

  it('may take its time, and nothing else may', async () => {
    const { open } = await listen();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const archive = pluginArchive();
      const upload = open('/plugin-previews/upload');
      upload.upload.write(archive.subarray(0, 50));
      const other = open('/plugin-previews', {
        'content-type': 'application/json',
        'content-length': '100',
      });
      other.upload.write('{');
      const gone = expect(other.answer).rejects.toThrow();
      const before = vi.getTimerCount();
      // Until both have reached the server, which then waits for the second one with a timer.
      for (let turn = 0; turn < 200; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBeGreaterThan(before);
      await vi.advanceTimersByTimeAsync(31_000);
      await gone;
      upload.upload.end(archive.subarray(50));
      expect((await upload.answer).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
