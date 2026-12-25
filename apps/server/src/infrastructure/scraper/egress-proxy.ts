import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { HTTPS_PORT, type Dialer } from './dialer.js';
import { PolicyViolation } from './violation.js';

export interface EgressProxyOptions {
  readonly dialer: Dialer;
  readonly allowedHosts: readonly string[];
  /** Total bytes that may be received from all hosts together. */
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}

export interface EgressProxy {
  readonly url: string;
  /** True once the byte budget has been used up. */
  readonly exceeded: boolean;
  /** Destinations that our policy refused. */
  readonly denied: readonly string[];
  close(): Promise<void>;
}

/**
 * A loopback proxy that only opens tunnels, and only through the dialer. One browser context uses
 * it, so it also covers what request interception misses, such as redirects.
 */
export async function openEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const { dialer, allowedHosts, maxBytes, signal } = options;
  const sockets = new Set<Duplex | Socket>();
  const denied: string[] = [];
  let received = 0;
  let closed = false;

  const track = (socket: Duplex | Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  };
  const answer = (client: Duplex, status: string) => {
    client.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
  };
  const refuse = (client: Duplex, target: string) => {
    if (denied.length < 100) denied.push(target);
    answer(client, '403 Forbidden');
  };

  async function tunnel(target: string, client: Duplex, head: Buffer): Promise<void> {
    const host = target.endsWith(`:${String(HTTPS_PORT)}`)
      ? target.slice(0, target.lastIndexOf(':'))
      : undefined;
    if (host === undefined || !allowedHosts.includes(host) || received > maxBytes) {
      refuse(client, target);
      return;
    }
    let upstream: Socket;
    try {
      upstream = await dialer.dial(host, allowedHosts, signal);
    } catch (error) {
      // An unreachable source is not a refusal of ours.
      if (error instanceof PolicyViolation) refuse(client, target);
      else answer(client, '502 Bad Gateway');
      return;
    }
    track(upstream);
    if (closed || client.destroyed) {
      upstream.destroy();
      return;
    }
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    upstream.on('data', (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received <= maxBytes) return;
      for (const socket of sockets) socket.destroy();
    });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  }

  // Anything but a tunnel is plain HTTP, which is never allowed. Dropping the connection keeps
  // the browser from mistaking a refusal of ours for an answer of the source.
  const server = createServer((request) => {
    if (denied.length < 100) denied.push(request.url ?? '');
    request.socket.destroy();
  });
  server.on('connection', track);
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.on('connect', (request, client, head) => {
    void tunnel(request.url ?? '', client, head);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    get exceeded() {
      return received > maxBytes;
    },
    denied,
    close: () => {
      closed = true;
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
