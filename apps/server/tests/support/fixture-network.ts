// An offline internet: fixture hosts "resolve" to public addresses, and connections to those
// addresses reach a local TLS server. The production address policy runs unchanged.
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NetworkOverrides } from '@trickster/server';

export const SITE = 'site.fixture.example';
export const CDN = 'cdn.fixture.example';
export const OTHER = 'other.fixture.example';
/** The hosts of the mock and sample providers. */
export const PROVIDER_HOSTS = ['catalog.mock.example', 'files.sample.example'];
export const PUBLIC_ADDRESS = '93.184.215.14';

function certificates(hosts: readonly string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'trickster-tls-'));
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
  const at = (name: string) => join(directory, name);
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  try {
    openssl(
      ...['req', '-x509', ...key, '-days', '2', '-subj', '/CN=Fixture CA'],
      ...['-keyout', at('ca.key'), '-out', at('ca.pem')],
    );
    openssl(
      ...['req', ...key, '-subj', '/CN=fixture', '-keyout', at('key.pem'), '-out', at('csr')],
    );
    writeFileSync(at('ext'), `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(',')}\n`);
    openssl(
      ...['x509', '-req', '-in', at('csr'), '-days', '2', '-extfile', at('ext')],
      ...['-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('cert.pem')],
    );
    const read = (name: string) => readFileSync(at(name), 'utf8');
    return { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export interface Received {
  readonly host: string;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export type Handler = (request: Received, response: ServerResponse) => void;

export function reply(
  status: number,
  body: string | Buffer = '',
  headers: Record<string, string> = {},
): Handler {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    response.end(body);
  };
}

export interface FixtureNetwork {
  readonly overrides: Required<Pick<NetworkOverrides, 'io' | 'ca' | 'browserArgs'>>;
  /** Handlers by `host/path`, without the query. Unknown paths answer 404. */
  readonly routes: Map<string, Handler>;
  readonly received: Received[];
  /** Addresses the dialer asked to connect to. */
  readonly connections: { address: string; port: number }[];
  /** What each name resolves to. Unlisted names resolve to a public address. */
  readonly dns: Map<string, readonly string[] | (() => readonly string[])>;
  /** Addresses where nothing answers. */
  readonly unreachable: Set<string>;
  /** Paths requested on `host`. */
  paths(host: string): string[];
  reset(): void;
  close(): Promise<void>;
}

export async function startFixtureNetwork(): Promise<FixtureNetwork> {
  const { ca, cert, key } = certificates([SITE, CDN, OTHER, ...PROVIDER_HOSTS]);
  const routes = new Map<string, Handler>();
  const received: Received[] = [];
  const connections: FixtureNetwork['connections'] = [];
  const dns: FixtureNetwork['dns'] = new Map();
  const unreachable = new Set<string>();

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const host = request.headers.host ?? '';
      const url = request.url ?? '/';
      const seen: Received = {
        host,
        method: request.method ?? '',
        url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString(),
      };
      received.push(seen);
      const handler = routes.get(`${host}${url.split('?')[0] ?? ''}`) ?? reply(404, 'not found');
      handler(seen, response);
    });
  };
  const server = createServer({ cert, key }, handle);
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');

  return {
    routes,
    received,
    connections,
    dns,
    unreachable,
    overrides: {
      ca,
      // Trusts this one key, and nothing else that would otherwise be refused.
      browserArgs: [`--ignore-certificate-errors-spki-list=${pin}`],
      io: {
        lookup: (host) => {
          const answer = dns.get(host) ?? [PUBLIC_ADDRESS];
          return Promise.resolve(typeof answer === 'function' ? answer() : answer);
        },
        connect: (address, wanted) => {
          connections.push({ address, port: wanted });
          // Port 1 of the loopback address refuses at once.
          return connect({ host: '127.0.0.1', port: unreachable.has(address) ? 1 : port });
        },
      },
    },
    paths: (host) => received.filter((r) => r.host === host).map((r) => r.url),
    reset: () => {
      routes.clear();
      received.length = 0;
      connections.length = 0;
      dns.clear();
      unreachable.clear();
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
