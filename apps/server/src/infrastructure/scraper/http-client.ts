import { request as sendRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { Writable, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { connect as connectTls } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  MAX_SCRAPER_BODY_BYTES,
  type Clock,
  type ScraperBody,
  type ScraperHeaders,
  type ScraperRequest,
  type ScraperResponse,
} from '@trickster/sdk';
import { SourceFailure } from '../../application/network/failure.js';
import type { Attempt } from '../../application/network/governor.js';
import type { Dialer } from './dialer.js';
import { failureOf } from './outcome.js';
import { isAllowedUrl, targetUrl } from './target.js';
import { PolicyViolation } from './violation.js';

export interface HttpClientOptions {
  readonly dialer: Dialer;
  readonly clock: Clock;
  readonly userAgent: string;
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string;
}

export interface HttpCall extends Attempt {
  readonly allowedHosts: readonly string[];
}

export type HttpClient = (request: ScraperRequest, call: HttpCall) => Promise<ScraperResponse>;

interface Payload {
  readonly type: string;
  readonly bytes: Buffer;
}

interface Exchange {
  readonly url: URL;
  readonly method: string;
  readonly headers: ScraperHeaders;
  readonly body: Payload | undefined;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DROPPED_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
]);
const DECODERS: Readonly<Record<string, () => Transform>> = {
  gzip: createGunzip,
  'x-gzip': createGunzip,
  deflate: createInflate,
  br: createBrotliDecompress,
};

function encode(body: ScraperBody): Payload {
  const [type, text] =
    body.type === 'json'
      ? ['application/json', JSON.stringify(body.value)]
      : [
          'application/x-www-form-urlencoded;charset=UTF-8',
          new URLSearchParams(body.fields).toString(),
        ];
  const bytes = Buffer.from(text);
  if (bytes.byteLength > MAX_SCRAPER_BODY_BYTES) {
    throw new PolicyViolation('The request body is too large');
  }
  return { type, bytes };
}

function tooLarge(): SourceFailure {
  return new SourceFailure('UNAVAILABLE', 'The response is too large', { impact: 'failure' });
}

/** Counts the bytes on both sides of decompression, so a small body cannot expand without end. */
async function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  // A response such as 204 or 304 has no body to decode, whatever its headers say.
  const empty = response.statusCode === 204 || response.statusCode === 304;
  const encoding = empty
    ? 'identity'
    : (response.headers['content-encoding']?.trim().toLowerCase() ?? 'identity');
  const create = Object.hasOwn(DECODERS, encoding) ? DECODERS[encoding] : undefined;
  if (create === undefined && encoding !== 'identity') {
    throw new SourceFailure('UNAVAILABLE', 'The response encoding is not supported', {
      impact: 'failure',
    });
  }
  let received = 0;
  response.on('data', (chunk: Buffer) => {
    received += chunk.byteLength;
    if (received > maxBytes) response.destroy(tooLarge());
  });

  const chunks: Buffer[] = [];
  let size = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        done(tooLarge());
        return;
      }
      chunks.push(chunk);
      done();
    },
  });
  if (create === undefined) await pipeline(response, sink);
  else await pipeline(response, create(), sink);
  return Buffer.concat(chunks, size);
}

function plainHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      value === undefined || DROPPED_HEADERS.has(name)
        ? []
        : [[name, Array.isArray(value) ? value.join(', ') : value]],
    ),
  );
}

export function createHttpClient(options: HttpClientOptions): HttpClient {
  const { dialer, clock, userAgent, maxResponseBytes, maxRedirects, ca } = options;

  function send(socket: Socket, exchange: Exchange, signal: AbortSignal): Promise<IncomingMessage> {
    const { url, method, headers, body } = exchange;
    const host = url.hostname;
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
    return new Promise((resolve, reject) => {
      const outgoing = sendRequest({
        createConnection: () => tls,
        host,
        method,
        path: `${url.pathname}${url.search}`,
        signal,
        headers: {
          host,
          'user-agent': userAgent,
          accept: '*/*',
          ...headers,
          'accept-encoding': 'gzip, deflate, br',
          connection: 'close',
          ...(body === undefined
            ? {}
            : { 'content-type': body.type, 'content-length': body.bytes.byteLength }),
        },
      });
      outgoing.on('response', resolve);
      outgoing.on('error', reject);
      outgoing.on('upgrade', (_response, upgraded) => {
        upgraded.destroy();
        reject(new Error('The source tried to switch protocols'));
      });
      outgoing.end(body?.bytes);
    });
  }

  /** Where a redirect leads, or a refusal. */
  function follow(exchange: Exchange, status: number, location: string, call: HttpCall): Exchange {
    const next = URL.canParse(location, exchange.url.href)
      ? new URL(location, exchange.url)
      : undefined;
    if (next === undefined || !isAllowedUrl(next, call.allowedHosts)) {
      throw new PolicyViolation('The source redirected to a destination that is not allowed');
    }
    next.hash = '';
    if (status === 307 || status === 308) {
      if (exchange.body !== undefined && next.hostname !== exchange.url.hostname) {
        throw new PolicyViolation('A request body cannot be redirected to another host');
      }
      return { ...exchange, url: next };
    }
    return { url: next, method: 'GET', headers: exchange.headers, body: undefined };
  }

  async function perform(start: Exchange, call: HttpCall): Promise<ScraperResponse> {
    let exchange = start;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const host = exchange.url.hostname;
      await call.pace(host);
      const socket = await dialer.dial(host, call.allowedHosts, call.signal);
      try {
        const response = await send(socket, exchange, call.signal);
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (REDIRECTS.has(status) && location !== undefined) {
          exchange = follow(exchange, status, location, call);
          continue;
        }
        const headers = plainHeaders(response.headers);
        const body = await readBody(response, maxResponseBytes).catch((error: unknown) => {
          // What the status and headers say still holds when the body cannot be read.
          throw failureOf({ status, headers, text: () => '' }, clock.now()) ?? error;
        });
        const failure = failureOf(
          { status, headers, text: () => body.toString('utf8') },
          clock.now(),
        );
        if (failure !== undefined) throw failure;
        return { status, headers, body };
      } finally {
        socket.destroy();
      }
    }
    throw new SourceFailure('UNAVAILABLE', 'Too many redirects', { impact: 'failure' });
  }

  return async (request, call) => {
    const start: Exchange = {
      url: targetUrl(request.host, request.path, request.query),
      method: request.method ?? 'GET',
      headers: request.headers ?? {},
      body: request.body === undefined ? undefined : encode(request.body),
    };
    try {
      return await perform(start, call);
    } catch (error) {
      if (error instanceof SourceFailure || error instanceof PolicyViolation) throw error;
      // Limits of our own, such as the rate limiter, already speak the SDK's language.
      if (error instanceof Error && error.name === 'ProviderError') throw error;
      throw new SourceFailure('UNAVAILABLE', 'The source could not be reached', {
        impact: 'failure',
        transient: true,
        cause: error,
      });
    }
  };
}
