// A source that answers while the server is busy. It needs a thread of its own: one in the same thread is as busy as
// the server, so it can never be faster.
import { connect } from 'node:net';
import { finished } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exchange } from '../../src/infrastructure/scraper/exchange.js';
import { SITE, startFixtureNetwork } from '../support/fixture-network.js';

const SIZE = 3_000_000;
const SOURCE = `
  const { parentPort, workerData } = require('node:worker_threads');
  const server = require('node:https').createServer(workerData, (request, response) => {
    const body = Buffer.alloc(${String(SIZE)}, 'x');
    if (request.url === '/cut') {
      response.writeHead(200, { 'content-length': body.length });
      response.write(body.subarray(0, 1000), () => request.socket.destroy());
    } else if (request.url !== '/silent') response.end(body);
  });
  server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

let worker: Worker;
let port: number;
let ca: string;

beforeAll(async () => {
  const network = await startFixtureNetwork();
  ({ ca } = network.overrides);
  worker = new Worker(SOURCE, { eval: true, workerData: network.identity });
  port = await new Promise<number>((resolve) => worker.once('message', resolve));
  await network.close();
});
afterAll(() => worker.terminate());

const busyFor = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};

async function ask(path: string, { stallMs = 0, signal = new AbortController().signal } = {}) {
  const socket = connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  const request = { host: SITE, method: 'GET', path, headers: { host: SITE, connection: 'close' } };
  const response = exchange(socket, request, { ca, signal });
  busyFor(stallMs);
  return { socket, response };
}

describe('exchange', () => {
  it('gets the whole answer of a source that is faster than the server', async () => {
    const { socket, response } = await ask('/', { stallMs: 30 });
    let size = 0;
    for await (const chunk of await response) size += (chunk as Buffer).byteLength;
    expect(size).toBe(SIZE);
    socket.destroy();
  });

  it('reports an answer that ends too early', async () => {
    const { response } = await ask('/cut');
    await expect(finished((await response).resume())).rejects.toMatchObject({ code: 'ECONNRESET' });
  });

  it('closes the connection when it is cancelled', async () => {
    const abort = new AbortController();
    const { socket, response } = await ask('/silent', { signal: abort.signal });
    const closed = new Promise((resolve) => socket.once('close', resolve));
    setTimeout(() => {
      abort.abort();
    }, 50);
    await expect(response).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
  });

  it('fails when the connection is lost before there is an answer', async () => {
    const { socket, response } = await ask('/silent');
    setTimeout(() => socket.destroy(), 50);
    await expect(response).rejects.toMatchObject({ code: 'ECONNRESET' });
  });
});
