import { request as sendRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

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
  // The request reports the failure; this keeps one that outlives it from going unhandled.
  tls.on('error', () => undefined);
  if (onSecure !== undefined) tls.once('secureConnect', onSecure);
  return new Promise((resolve, reject) => {
    const outgoing = sendRequest({
      createConnection: () => tls,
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
