import { lookup } from 'node:dns/promises';
import { connect, type Socket } from 'node:net';
import { isExactHostname } from '@trickstarr/sdk';
import { isPublicAddress } from './address-policy.js';
import { PolicyViolation } from './violation.js';

export const HTTPS_PORT = 443;

/** The operating system's resolver and sockets. Tests substitute both. */
export interface NetworkIo {
  lookup(host: string): Promise<readonly string[]>;
  connect(address: string, port: number): Socket;
}

export const systemNetworkIo: NetworkIo = Object.freeze({
  lookup: async (host: string) =>
    (await lookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address),
  connect: (address: string, port: number) => connect({ host: address, port }),
});

export interface Dialer {
  /** Opens a connection to port 443 of a declared host. */
  dial(host: string, allowedHosts: readonly string[], signal: AbortSignal): Promise<Socket>;
}

/** Rejects as soon as the signal aborts, for work that cannot itself be cancelled. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function opened(socket: Socket, signal: AbortSignal): Promise<Socket> {
  const connected = new Promise<Socket>((resolve, reject) => {
    socket.once('connect', () => {
      resolve(socket);
    });
    // Stays attached: a later error must never be left unhandled.
    socket.on('error', reject);
  });
  return abortable(connected, signal).catch((error: unknown) => {
    socket.destroy();
    throw error;
  });
}

/**
 * The only way out of the process. The name is resolved once, every answer is checked, and the
 * connection goes to a checked address, so a second lookup cannot redirect it (DNS rebinding).
 */
export function createDialer(io: NetworkIo): Dialer {
  return {
    dial: async (host, allowedHosts, signal) => {
      if (!allowedHosts.includes(host) || !isExactHostname(host)) {
        throw new PolicyViolation(`"${host}" is not an allowed host`);
      }
      const addresses = await abortable(io.lookup(host), signal);
      if (!addresses.every(isPublicAddress)) {
        throw new PolicyViolation(`"${host}" resolves to an address that is not public`);
      }
      let failure: unknown = new Error(`"${host}" has no address`);
      for (const address of addresses) {
        try {
          return await opened(io.connect(address, HTTPS_PORT), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          failure = error;
        }
      }
      throw failure;
    },
  };
}
