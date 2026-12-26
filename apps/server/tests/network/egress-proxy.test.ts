// Speaks to the proxy the way a browser, or something pretending to be one, would.
import { X509Certificate } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { ProviderError } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDialer, type NetworkIo } from '../../src/infrastructure/scraper/dialer.js';
import {
  openEgressProxy,
  TUNNEL_LIMITS,
  type EgressProxy,
  type EgressProxyOptions,
} from '../../src/infrastructure/scraper/egress-proxy.js';
import { createTlsIdentity } from '../../src/infrastructure/scraper/tls-identity.js';
import {
  CDN,
  OTHER,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';

const identity = createTlsIdentity();
let network: FixtureNetwork;
const proxies: EgressProxy[] = [];
const clients: Socket[] = [];

beforeAll(async () => {
  network = await startFixtureNetwork();
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  network.reset();
});
afterAll(() => network.close());

async function open(options: Partial<EgressProxyOptions> = {}, io?: NetworkIo) {
  const admit = vi.fn<EgressProxyOptions['admit']>(() => Promise.resolve());
  const onExhausted = vi.fn<(reason: Error) => void>();
  const proxy = await openEgressProxy({
    dialer: createDialer(io ?? network.overrides.io),
    ca: network.overrides.ca,
    identity,
    allowedHosts: [SITE, CDN],
    maxRequests: 100,
    maxBytes: 1_000_000,
    signal: new AbortController().signal,
    admit,
    onExhausted,
    ...options,
  });
  proxies.push(proxy);
  return { proxy, admit, onExhausted };
}

const credentials = (proxy: EgressProxy) => {
  const { username, password } = proxy.access();
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
};

/** A connection to the proxy, and everything that arrives on it until it is closed. */
function dial(proxy: EgressProxy) {
  const socket = connect({ host: '127.0.0.1', port: Number(new URL(proxy.access().server).port) });
  clients.push(socket);
  return { socket, ...collect(socket) };
}
function collect(socket: Socket) {
  let text = '';
  socket.on('data', (chunk: Buffer) => (text += chunk.toString('latin1')));
  socket.on('error', () => undefined);
  const closed = new Promise<string>((resolve) => {
    socket.once('close', () => {
      resolve(text);
    });
  });
  return { closed, text: () => text };
}

const connectTo = (target: string, authorization?: string) =>
  `CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n` +
  `${authorization === undefined ? '' : `proxy-authorization: ${authorization}\r\n`}\r\n`;

/** An authorized tunnel, before any TLS. */
async function tunnel(proxy: EgressProxy, host = SITE) {
  const { socket, text, closed } = dial(proxy);
  socket.write(connectTo(`${host}:443`, credentials(proxy)));
  await vi.waitFor(() => {
    expect(text()).toContain('200 Connection Established');
  });
  return { socket, closed };
}

/** Sends `message` through a tunnel and returns what comes back before the connection closes. */
async function exchange(proxy: EgressProxy, message: string) {
  const { socket } = await tunnel(proxy);
  socket.removeAllListeners('data');
  const tls: TLSSocket = connectTls({ socket, rejectUnauthorized: false, servername: SITE });
  const { closed } = collect(tls);
  tls.write(message);
  return { tls, closed };
}
const get = (path = '/', extra = '', host = SITE) =>
  `GET ${path} HTTP/1.1\r\nhost: ${host}\r\n${extra}\r\n`;

describe('credentials', () => {
  it('are different for every context', async () => {
    const [first, second] = await Promise.all([open(), open()]);
    const passwords = [first, second].map(({ proxy }) => proxy.access().password);
    expect(new Set(passwords).size).toBe(2);
    expect(passwords.every((password) => password.length >= 43)).toBe(true);
  });

  it('let nobody in without them, and open nothing', async () => {
    const { proxy, admit } = await open();
    const { proxy: neighbour } = await open();
    const { username, password } = proxy.access();
    for (const wrong of [
      undefined,
      '',
      'Basic',
      'Bearer x',
      `Basic ${Buffer.from(`${username}:`).toString('base64')}`,
      `Basic ${Buffer.from(password).toString('base64')}`,
      credentials(neighbour),
    ]) {
      const { socket, closed } = dial(proxy);
      socket.write(connectTo(`${SITE}:443`, wrong));
      const answer = await closed;
      expect(answer).toMatch(/^HTTP\/1\.1 407 /);
      expect(answer).toContain('proxy-authenticate: Basic');
      expect(answer).not.toContain(password);
    }
    expect(admit).not.toHaveBeenCalled();
    expect(network.connections).toEqual([]);
  });

  it('do not show when the proxy is printed or serialized', async () => {
    const { proxy } = await open();
    const { password } = proxy.access();
    expect(inspect(proxy, { depth: 9, showHidden: true })).not.toContain(password);
    expect(JSON.stringify(proxy)).not.toContain(password);
  });
});

describe('tunnels', () => {
  it.each([`${OTHER}:443`, `${SITE}:80`, SITE, '127.0.0.1:443', '169.254.169.254:443', ''])(
    'refuses one to %j, even with credentials',
    async (target) => {
      const { proxy } = await open();
      const { socket, closed } = dial(proxy);
      socket.write(connectTo(target, credentials(proxy)));
      expect(await closed).not.toContain('200');
      expect(network.connections).toEqual([]);
    },
  );

  it.each([
    ['plain HTTP', `GET http://${SITE}/ HTTP/1.1\r\nhost: ${SITE}\r\n`],
    [
      'a WebSocket',
      `GET http://${SITE}/ HTTP/1.1\r\nhost: ${SITE}\r\nconnection: upgrade\r\nupgrade: websocket\r\n`,
    ],
    ['nonsense', 'nonsense\r\n'],
  ])('drops %s without an answer', async (_name, message) => {
    const { proxy } = await open();
    const { socket, closed } = dial(proxy);
    socket.write(`${message}proxy-authorization: ${credentials(proxy)}\r\n\r\n`);
    expect(await closed).toBe('');
    const stranger = dial(proxy);
    const before = proxy.denied;
    stranger.socket.write(`${message}\r\n`);
    expect(await stranger.closed).toBe('');
    expect(proxy.denied).toBe(before);
    expect(network.connections).toEqual([]);
  });

  it('reaches no source until a request has been admitted', async () => {
    let release: () => void = () => undefined;
    const admit = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { proxy } = await open({ admit });
    network.routes.set(`${SITE}/`, reply(200, 'hello'));

    // A tunnel alone, as a preconnect opens, costs the source nothing.
    await tunnel(proxy);
    expect(admit).not.toHaveBeenCalled();

    const { closed } = await exchange(proxy, get());
    await vi.waitFor(() => {
      expect(admit).toHaveBeenCalledWith(SITE, expect.any(AbortSignal));
    });
    expect(network.connections).toEqual([]);
    release();
    expect(await closed).toContain('hello');
    expect(network.connections).toHaveLength(1);
  });

  it('bounds connections without credentials, and drops them in time', async () => {
    const { proxy } = await open({
      limits: { maxConnections: 10, maxPending: 2, handshakeMs: 300 },
    });
    const silent = [dial(proxy), dial(proxy)];
    await vi.waitFor(() => {
      expect(silent.every(({ socket }) => !socket.connecting)).toBe(true);
    });
    const third = dial(proxy);
    third.socket.write(connectTo(`${SITE}:443`, credentials(proxy)));
    expect(await third.closed).toBe('');

    // The silent ones run out of time, which makes room again.
    await Promise.all(silent.map(({ closed }) => closed));
    await tunnel(proxy);
  });

  it('bounds the connections of one context', async () => {
    const { proxy } = await open({ limits: { ...TUNNEL_LIMITS, maxConnections: 2 } });
    const first = await tunnel(proxy);
    await tunnel(proxy);
    expect(await dial(proxy).closed).toBe('');

    first.socket.destroy();
    await expect
      .poll(() => {
        const { socket, closed } = dial(proxy);
        socket.write(connectTo(`${SITE}:443`, credentials(proxy)));
        const answered = new Promise((resolve) =>
          socket.once('data', () => {
            resolve('answered');
          }),
        );
        return Promise.race([answered, closed]);
      })
      .toBe('answered');
  });

  it('drops a tunnel that never starts TLS, or speaks something else', async () => {
    const { proxy } = await open({ limits: { ...TUNNEL_LIMITS, handshakeMs: 300 } });
    const silent = await tunnel(proxy);
    const plain = await tunnel(proxy);
    plain.socket.write(get());
    await Promise.all([silent.closed, plain.closed]);
    expect(network.connections).toEqual([]);
  });

  it('gives up on a source that accepts but never finishes TLS', async () => {
    const held = new Set<Socket>();
    const mute: Server = createServer((socket) => held.add(socket.resume()));
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
    const { port } = mute.address() as AddressInfo;
    const { proxy, onExhausted } = await open(
      { limits: { ...TUNNEL_LIMITS, handshakeMs: 300 } },
      { ...network.overrides.io, connect: () => connect({ host: '127.0.0.1', port }) },
    );
    const { closed } = await exchange(proxy, get());
    expect(await closed).toBe('');
    expect(onExhausted).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect([...held].every((socket) => socket.readableEnded)).toBe(true);
    });
    expect(held.size).toBe(1);
    for (const socket of held) socket.destroy();
    mute.close();
  });
});

describe('requests inside a tunnel', () => {
  it.each([
    ['POST', `POST / HTTP/1.1\r\nhost: ${SITE}\r\ncontent-length: 1\r\n\r\nx`],
    ['PUT', `PUT / HTTP/1.1\r\nhost: ${SITE}\r\ncontent-length: 0\r\n\r\n`],
    ['PATCH', `PATCH / HTTP/1.1\r\nhost: ${SITE}\r\ncontent-length: 1\r\n\r\nx`],
    ['DELETE', `DELETE / HTTP/1.1\r\nhost: ${SITE}\r\n\r\n`],
    ['OPTIONS', `OPTIONS / HTTP/1.1\r\nhost: ${SITE}\r\n\r\n`],
    ['a GET with a body', get('/', 'content-length: 1\r\n').concat('x')],
    ['a GET with a chunked body', get('/', 'transfer-encoding: chunked\r\n').concat('0\r\n\r\n')],
    ['a WebSocket', get('/', 'connection: Upgrade\r\nupgrade: websocket\r\n')],
    ['a tunnel of its own', connectTo(`${SITE}:443`)],
    ['an undeclared host', get('/', '', OTHER)],
    ['another port', get('/', '', `${SITE}:8443`)],
    ['an absolute target', get(`https://${OTHER}/`)],
  ])('refuses %s, without asking or telling anyone', async (_name, message) => {
    const { proxy, admit } = await open();
    const { closed } = await exchange(proxy, message);
    expect(await closed).toBe('');
    expect(admit).not.toHaveBeenCalled();
    expect(network.connections).toEqual([]);
    expect(proxy.denied).toBe(1);
  });

  it('refuses a declared host that resolves to a private address', async () => {
    network.dns.set(SITE, ['10.0.0.1']);
    const { proxy } = await open();
    const { closed } = await exchange(proxy, get());
    expect(await closed).toBe('');
    expect(proxy.denied).toBe(1);
    expect(network.connections).toEqual([]);
  });

  it('refuses a source whose certificate is not trusted', async () => {
    const { proxy } = await open({ ca: undefined });
    const { closed } = await exchange(proxy, get());
    expect(await closed).toBe('');
    expect(network.received).toEqual([]);
  });

  it('passes on headers, except those of one connection and any challenge', async () => {
    network.routes.set(`${SITE}/`, (_request, response) => {
      response.writeHead(401, {
        'x-kept': 'yes',
        'set-cookie': ['a=1', 'b=2'],
        'www-authenticate': 'Basic realm="source"',
        'proxy-authenticate': 'Basic realm="source"',
        'keep-alive': 'timeout=60',
      });
      response.end('body');
    });
    const { proxy } = await open();
    const { closed } = await exchange(
      proxy,
      get('/', 'X-Page: 1\r\nx-hop: 1\r\nconnection: x-hop\r\nproxy-authorization: secret\r\n'),
    );
    const answer = await closed;
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect(answer).toContain('x-kept: yes');
    expect(answer).toContain('set-cookie: a=1\r\nset-cookie: b=2');
    expect(answer).toContain('body');
    expect(answer).not.toMatch(/authenticate|keep-alive/i);
    expect(network.received[0]?.headers).toEqual({
      host: SITE,
      'x-page': '1',
      connection: 'close',
    });
  });

  it('answers one request per connection, so the browser has none to repeat silently', async () => {
    network.routes.set(`${SITE}/`, (_request, response) => response.destroy());
    const { proxy } = await open();
    const { closed } = await exchange(proxy, get());
    expect(await closed).toBe('');
    expect(network.received).toHaveLength(1);
  });

  it('stops asking when the browser has gone', async () => {
    const seen: AbortSignal[] = [];
    const { proxy, onExhausted } = await open({
      admit: (_host, signal) => {
        seen.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new ProviderError('CANCELLED', 'gone'));
          });
        });
      },
    });
    const { tls } = await exchange(proxy, get());
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    tls.destroy();
    await vi.waitFor(() => {
      expect(seen[0]?.aborted).toBe(true);
    });
    expect(onExhausted).not.toHaveBeenCalled();
    expect(network.connections).toEqual([]);
  });

  it('reports why a request was not admitted, and sends nothing', async () => {
    const reason = new ProviderError('RATE_LIMITED', 'suspended');
    const { proxy, onExhausted } = await open({ admit: () => Promise.reject(reason) });
    const { closed } = await exchange(proxy, get());
    expect(await closed).toBe('');
    expect(onExhausted).toHaveBeenCalledExactlyOnceWith(reason);
    expect(network.connections).toEqual([]);
  });

  it('sends no request beyond the limit', async () => {
    const { proxy, onExhausted } = await open({ maxRequests: 2 });
    for (let i = 0; i < 3; i += 1) await (await exchange(proxy, get())).closed;
    expect(network.received).toHaveLength(2);
    expect(onExhausted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'The page made too many requests' }),
    );
  });

  it('cuts everything off once too much has arrived', async () => {
    network.routes.set(`${SITE}/`, reply(200, 'x'.repeat(300_000)));
    const { proxy, onExhausted } = await open({ maxBytes: 100_000 });
    const idle = await tunnel(proxy);
    const { closed } = await exchange(proxy, get());
    expect((await closed).length).toBeLessThan(300_000);
    await idle.closed;
    expect(onExhausted).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'The page is too large' }),
    );
  });
});

describe('cleanup', () => {
  it('completes when the byte limit cuts off an answer half way', async () => {
    network.routes.set(`${SITE}/`, reply(200, 'x'.repeat(200_000)));
    // Which chunk crosses the limit varies, and once decided whether this ever finished.
    await Promise.all(
      Array.from({ length: 30 }, async (_, n) => {
        const { proxy } = await open({ maxBytes: 20_000 + n * 5000 });
        const { closed } = await exchange(proxy, get());
        await closed;
        await proxy.close();
      }),
    );
  });

  /** A request the source received and never answers, and the source's end of it. */
  async function hanging(proxy: EgressProxy) {
    let dropped: () => void = () => undefined;
    const cut = new Promise<void>((resolve) => (dropped = resolve));
    network.routes.set(`${SITE}/`, (_request, response) => {
      response.once('close', dropped);
    });
    const { closed } = await exchange(proxy, get());
    await vi.waitFor(() => {
      expect(network.received).toHaveLength(1);
    });
    return { closed, cut };
  }
  const refuses = async (proxy: EgressProxy) => {
    const { socket, closed } = dial(proxy);
    const error = new Promise<unknown>((resolve) => socket.once('error', resolve));
    expect(await error).toMatchObject({ code: 'ECONNREFUSED' });
    await closed;
  };

  it('closes both ends of everything on close, and stops listening', async () => {
    const { proxy } = await open();
    const { closed, cut } = await hanging(proxy);
    const waiting = dial(proxy);
    await proxy.close();
    await Promise.all([closed, cut, waiting.closed]);
    await refuses(proxy);
  });

  it('does the same as soon as the call is aborted, before anyone closes it', async () => {
    const controller = new AbortController();
    const { proxy } = await open({ signal: controller.signal });
    const { closed, cut } = await hanging(proxy);
    const idle = await tunnel(proxy);
    controller.abort();
    await Promise.all([closed, cut, idle.closed]);
    // Whoever connects in the meantime gets nothing either.
    expect(await dial(proxy).closed).toBe('');
  });

  it('serves nobody if the call was aborted before it opened', async () => {
    const { proxy } = await open({ signal: AbortSignal.abort() });
    const { socket, closed } = dial(proxy);
    socket.write(connectTo(`${SITE}:443`, credentials(proxy)));
    expect(await closed).toBe('');
  });
});

describe('the identity shown to the browser', () => {
  it('is new each time, and signed by its own key', () => {
    const other = createTlsIdentity();
    expect(other.pin).not.toBe(identity.pin);
    const certificate = new X509Certificate(identity.cert);
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.subject).toBe('CN=Trickstarr egress');
  });
});
