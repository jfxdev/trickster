import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SourceFailure } from '../../application/network/failure.js';
import { Secret } from '../secrets.js';
import { abortable, HTTPS_PORT, type Dialer } from './dialer.js';
import { exchange } from './exchange.js';
import { isReadMethod } from './target.js';
import type { TlsIdentity } from './tls-identity.js';
import { PolicyViolation } from './violation.js';

export interface TunnelLimits {
  /** Connections from the browser, whatever their state. */
  readonly maxConnections: number;
  /** Connections that have not yet shown the credentials. */
  readonly maxPending: number;
  /** For each of: showing the credentials, TLS with the browser, and reaching the source. */
  readonly handshakeMs: number;
}

/** Chromium opens at most 32 connections to one proxy; the rest leaves room for closing ones. */
export const TUNNEL_LIMITS: TunnelLimits = Object.freeze({
  maxConnections: 64,
  maxPending: 32,
  handshakeMs: 10_000,
});

export interface EgressProxyOptions {
  readonly dialer: Dialer;
  readonly identity: TlsIdentity;
  readonly allowedHosts: readonly string[];
  /** Requests that may be made, and bytes that may be received, by all hosts together. */
  readonly maxRequests: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  /** Waits until a request may leave, or rejects if it may not. */
  readonly admit: (host: string, signal: AbortSignal) => Promise<void>;
  /** Told when the page has used up what it may, so nothing it still wants will be sent. */
  readonly onExhausted: (reason: Error) => void;
  readonly limits?: TunnelLimits;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string | undefined;
}

export interface EgressProxy {
  /** Where the browser finds the proxy, and the credentials only this context knows. */
  access(): { readonly server: string; readonly username: string; readonly password: string };
  /** How many requests and tunnels our policy refused. */
  readonly denied: number;
  /** Resolves once every connection is closed and no request is left running. */
  close(): Promise<void>;
}

const USERNAME = 'trickstarr';

// These belong to one connection, not to the message.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const DROPPED_FROM_REQUESTS = new Set([...HOP_BY_HOP, 'host']);
// Playwright answers any challenge with the credentials of the proxy, so no source may pose one.
const DROPPED_FROM_RESPONSES = new Set([...HOP_BY_HOP, 'www-authenticate']);

/** Copies headers as they were written, without the ones in `dropped`. */
function copyHeaders(message: IncomingMessage, dropped: ReadonlySet<string>): string[] {
  const named = (message.headers.connection ?? '').toLowerCase().split(/\s*,\s*/);
  const { rawHeaders } = message;
  const kept: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const [name = '', value = ''] = rawHeaders.slice(i, i + 2);
    const key = name.toLowerCase();
    if (!dropped.has(key) && !named.includes(key)) kept.push(name, value);
  }
  return kept;
}

function hasBody({ headers }: IncomingMessage): boolean {
  return headers['transfer-encoding'] !== undefined || (headers['content-length'] ?? '0') !== '0';
}

/**
 * The browser's only way out. One browser context uses it, with credentials of its own. It ends
 * the browser's TLS, so it sees every request, including those that request interception does not
 * report: redirects, prefetches and whatever workers or the browser itself send. Each one is
 * checked, counted and paced here, and leaves through the dialer over a connection of its own.
 */
export async function openEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const { dialer, identity, allowedHosts, maxRequests, maxBytes, admit, onExhausted, ca } = options;
  const { maxConnections, maxPending, handshakeMs } = options.limits ?? TUNNEL_LIMITS;
  const password = randomBytes(32).toString('base64url');
  const expected = new Secret(`Basic ${Buffer.from(`${USERNAME}:${password}`).toString('base64')}`);
  const stop = new AbortController();
  const sockets = new Set<Duplex>();
  /** Ends the wait for the credentials of a connection. */
  const pending = new Map<Duplex, NodeJS.Timeout>();
  const running = new Set<Promise<void>>();
  let requests = 0;
  let received = 0;
  let denied = 0;

  /** Dropped rather than answered, so that no refusal of ours looks like an answer of the source. */
  const deny = (socket: Duplex) => {
    denied += 1;
    socket.destroy();
  };
  const answer = (client: Duplex, status: string, ...headers: string[]) => {
    const lines = [`HTTP/1.1 ${status}`, 'connection: close', 'content-length: 0', ...headers];
    client.end(`${lines.join('\r\n')}\r\n\r\n`, () => client.destroy());
  };
  const settle = (client: Duplex) => {
    clearTimeout(pending.get(client));
    pending.delete(client);
  };

  function receive(bytes: number): void {
    received += bytes;
    if (received <= maxBytes) return;
    onExhausted(new SourceFailure('UNAVAILABLE', 'The page is too large', { impact: 'failure' }));
    stop.abort();
  }

  /** Opens a verified connection to the source, within a time of its own, and asks it. */
  async function ask(host: string, request: IncomingMessage, signal: AbortSignal) {
    const late = new AbortController();
    const timer = setTimeout(() => {
      late.abort(new Error('The source took too long to connect'));
    }, handshakeMs);
    const bounded = AbortSignal.any([signal, late.signal]);
    let socket: Socket | undefined;
    try {
      socket = await dialer.dial(host, allowedHosts, bounded);
      const upstream = await exchange(
        socket,
        {
          host,
          method: request.method ?? '',
          path: request.url ?? '/',
          headers: [
            ...['Host', host],
            ...copyHeaders(request, DROPPED_FROM_REQUESTS),
            ...['Connection', 'close'],
          ],
        },
        {
          signal: bounded,
          ca,
          onSecure: () => {
            clearTimeout(timer);
          },
        },
      );
      return { socket, upstream };
    } catch (error) {
      socket?.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function forward(
    host: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const gone = new AbortController();
    response.once('close', () => {
      gone.abort();
    });
    const signal = AbortSignal.any([stop.signal, gone.signal]);
    try {
      await admit(host, signal);
    } catch (error) {
      // Unless the browser gave up on it, no later request will be admitted either.
      if (!signal.aborted) onExhausted(error as Error);
      throw error;
    }
    const { socket, upstream } = await ask(host, request, signal);
    try {
      receive(upstream.rawHeaders.join('').length);
      upstream.on('data', (chunk: Buffer) => {
        receive(chunk.byteLength);
      });
      response.sendDate = false;
      response.writeHead(upstream.statusCode ?? 0, upstream.statusMessage, [
        ...copyHeaders(upstream, DROPPED_FROM_RESPONSES),
        // One request per tunnel. Chromium silently repeats one that fails on a reused connection.
        ...['Connection', 'close'],
      ]);
      // Not left to the pipeline's own signal: on Node 24 it can stay pending if the abort comes
      // from one of its own chunks, as `receive` may cause, and cleanup would wait forever.
      await abortable(pipeline(upstream, response), signal);
    } finally {
      socket.destroy();
    }
  }

  function handle(request: IncomingMessage, response: ServerResponse): void {
    const client = request.socket;
    const host = request.headers.host ?? '';
    requests += 1;
    if (requests > maxRequests) {
      onExhausted(
        new SourceFailure('UNAVAILABLE', 'The page made too many requests', { impact: 'failure' }),
      );
      client.destroy();
      return;
    }
    if (
      !allowedHosts.includes(host) ||
      !isReadMethod(request.method ?? '') ||
      hasBody(request) ||
      !(request.url ?? '').startsWith('/')
    ) {
      deny(client);
      return;
    }
    const work = forward(host, request, response)
      .catch((error: unknown) => {
        if (error instanceof PolicyViolation) denied += 1;
        client.destroy();
      })
      .finally(() => running.delete(work));
    running.add(work);
  }

  // Reads what is inside the tunnels. It never listens: connections are handed to it.
  const inside = createTlsServer(
    { key: identity.key, cert: identity.cert, handshakeTimeout: handshakeMs },
    handle,
  );
  inside.on('connect', (_request, socket) => {
    deny(socket);
  });
  // A WebSocket, which nothing here could govern once it is open.
  inside.on('upgrade', (_request, socket) => {
    deny(socket);
  });
  inside.on('clientError', (_error, socket) => {
    socket.destroy();
  });

  const isKnown = ({ headers }: IncomingMessage) =>
    expected.matches(headers['proxy-authorization'] ?? '');
  // Anything but a tunnel is plain HTTP, which is never allowed. A stranger's does not count: it
  // says nothing about the page.
  const refusePlain = (request: IncomingMessage, socket: Duplex) => {
    if (isKnown(request)) deny(socket);
    else socket.destroy();
  };
  const server = createServer((request) => {
    refusePlain(request, request.socket);
  });
  server.on('upgrade', refusePlain);
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });
  server.on('connection', (client: Socket) => {
    if (stop.signal.aborted || sockets.size >= maxConnections || pending.size >= maxPending) {
      client.destroy();
      return;
    }
    // Otherwise a browser that leaves before TLS has started keeps its place until the timeout.
    client.allowHalfOpen = false;
    sockets.add(client);
    pending.set(
      client,
      setTimeout(() => client.destroy(), handshakeMs),
    );
    client.on('error', () => client.destroy());
    client.once('close', () => {
      settle(client);
      sockets.delete(client);
    });
  });
  server.on('connect', (request, client, head) => {
    if (!isKnown(request)) {
      answer(
        client,
        '407 Proxy Authentication Required',
        'proxy-authenticate: Basic realm="egress"',
      );
      return;
    }
    const target = request.url ?? '';
    if (!allowedHosts.some((host) => target === `${host}:${String(HTTPS_PORT)}`)) {
      denied += 1;
      answer(client, '403 Forbidden');
      return;
    }
    settle(client);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) client.unshift(head);
    inside.emit('connection', client);
  });

  // However the render ends, nothing it started may go on.
  stop.signal.addEventListener('abort', () => {
    for (const socket of sockets) socket.destroy();
  });
  const onAbort = () => {
    stop.abort();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) onAbort();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    access: () => ({ server: `http://127.0.0.1:${String(port)}`, username: USERNAME, password }),
    get denied() {
      return denied;
    },
    close: async () => {
      options.signal.removeEventListener('abort', onAbort);
      stop.abort();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await Promise.all(running);
    },
  };
}
