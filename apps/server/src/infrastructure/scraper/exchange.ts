import { request as sendRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { connect as connectTls, type TLSSocket } from 'node:tls';

export interface OutgoingRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  /** Complete, including `host` and `connection`. A list alternates names and values. */
  readonly headers: Readonly<Record<string, string | number | undefined>> | readonly string[];
  readonly body?: Buffer | undefined;
}

export interface ExchangeOptions {
  readonly signal: AbortSignal;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string | undefined;
  /** Called once the source has proven who it is. */
  readonly onSecure?: () => void;
}

/**
 * The connection as a plain stream. Node.js 26 refuses to send a request over a socket on which something has arrived
 * already, as an answer nobody asked for. Here that is the source's part of the TLS handshake, whenever it is faster
 * than this process, and the request fails with "socket hang up".
 */
function streamOver(tls: TLSSocket): Duplex {
  const stream = new Duplex({
    allowHalfOpen: false,
    read: () => void tls.resume(),
    write: (chunk: Buffer, encoding, done) => void tls.write(chunk, encoding, done),
    final: (done) => void tls.end(done),
    destroy: (error, done) => {
      tls.destroy();
      done(error);
    },
  });
  tls.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) tls.pause();
  });
  tls.on('end', () => stream.push(null));
  tls.on('error', (error: Error) => stream.destroy(error));
  tls.on('close', () => {
    // After a regular end there may be something left to read.
    if (!tls.readableEnded) stream.destroy();
  });
  return stream;
}

/**
 * Sends one request over a dialed socket and resolves with the headers of the answer. Both
 * transports use it, so a source is always verified in the same way.
 */
export function exchange(
  socket: Socket,
  request: OutgoingRequest,
  options: ExchangeOptions,
): Promise<IncomingMessage> {
  const { host, method, path, headers, body } = request;
  const { signal, ca, onSecure } = options;
  const tls = connectTls({
    socket,
    servername: host,
    // Explicit, so that no environment setting can turn verification off.
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ALPNProtocols: ['http/1.1'],
    ...(ca === undefined ? {} : { ca }),
  });
  const stream = streamOver(tls);
  // The request reports the failure; this keeps one that outlives it from going unhandled.
  stream.on('error', () => undefined);
  if (onSecure !== undefined) tls.once('secureConnect', onSecure);
  return new Promise((resolve, reject) => {
    const outgoing = sendRequest({
      createConnection: () => stream,
      host,
      method,
      path,
      signal,
      headers,
    });
    outgoing.on('response', resolve);
    outgoing.on('error', reject);
    outgoing.on('upgrade', (_response, upgraded) => {
      upgraded.destroy();
      reject(new Error('The source tried to switch protocols'));
    });
    outgoing.end(body);
  });
}
