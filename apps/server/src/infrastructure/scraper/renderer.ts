import type { Clock, RenderedPage, RenderRequest } from '@trickster/sdk';
import type { BrowserContext, Page, Response, Route } from 'playwright-core';
import { SourceFailure } from '../../application/network/failure.js';
import type { Attempt } from '../../application/network/governor.js';
import type { AdBlocker } from './ad-blocker.js';
import type { BrowserPool } from './browser-pool.js';
import type { Dialer } from './dialer.js';
import { openEgressProxy, type EgressProxy } from './egress-proxy.js';
import { failureOf } from './outcome.js';
import { isAllowedUrl, targetUrl } from './target.js';
import { PolicyViolation } from './violation.js';

export interface RendererOptions {
  readonly pool: BrowserPool;
  readonly dialer: Dialer;
  readonly blocker: AdBlocker;
  readonly clock: Clock;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly maxBytes: number;
}

export interface RenderCall extends Attempt {
  readonly allowedHosts: readonly string[];
  /** Told what a finished render refused, for diagnostics. */
  readonly onBlocked: (counts: { readonly ads: number; readonly denied: number }) => void;
}

export type Renderer = (request: RenderRequest, call: RenderCall) => Promise<RenderedPage>;

// None of these changes the markup a provider reads.
const UNNEEDED_TYPES = new Set(['image', 'media', 'font']);

// Peer connections and WebTransport would leave the proxy's reach.
const DISABLE_PEER_APIS = `for (const name of
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebTransport']) {
  Object.defineProperty(globalThis, name, { value: undefined });
}`;

interface Traffic {
  requests: number;
  bytes: number;
  ads: number;
  denied: number;
  /** The page tried to take its top frame somewhere that is not allowed. */
  escaped: boolean;
  /** The first document arrived. */
  loaded: boolean;
}

function tooLarge(): SourceFailure {
  return new SourceFailure('UNAVAILABLE', 'The page is too large', { impact: 'failure' });
}

export function createRenderer(options: RendererOptions): Renderer {
  const { pool, dialer, blocker, clock, maxResponseBytes, maxRequests, maxBytes } = options;

  async function filter(route: Route, traffic: Traffic, call: RenderCall): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const topNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;

    if (!isAllowedUrl(url, call.allowedHosts)) {
      traffic.denied += 1;
    } else if (UNNEEDED_TYPES.has(type) || (traffic.requests += 1) > maxRequests) {
      // Not counted as ads or refusals.
    } else if (
      !topNavigation &&
      blocker.blocks({ url: url.href, sourceUrl: request.frame().url(), type })
    ) {
      traffic.ads += 1;
    } else {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  }

  async function prepare(
    context: BrowserContext,
    traffic: Traffic,
    call: RenderCall,
  ): Promise<Page> {
    await context.route('**/*', (route) =>
      // A request that cannot be judged is refused. The context may also be closing.
      filter(route, traffic, call).catch(() => route.abort().catch(() => undefined)),
    );
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.addInitScript({ content: DISABLE_PEER_APIS });
    const page = await context.newPage();
    context.on('page', (popup) => void popup.close().catch(() => undefined));
    page.on('request', (request) => {
      // Unlike routing, this also reports each redirect.
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      if (isAllowedUrl(new URL(request.url()), call.allowedHosts)) return;
      // What is left of the page is not what was asked for, so the render ends here.
      traffic.escaped = true;
      void context.close().catch(() => undefined);
    });
    // Counts decoded bytes, which the proxy cannot see inside its tunnels.
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    session.on('Network.dataReceived', ({ dataLength }) => {
      traffic.bytes += dataLength;
      if (traffic.bytes > maxBytes) void context.close().catch(() => undefined);
    });
    return page;
  }

  const escaped = () => new PolicyViolation('The page led to a destination that is not allowed');

  /** Explains why a page could not be loaded or read. */
  function explain(error: unknown, traffic: Traffic, proxy: EgressProxy): Error {
    if (traffic.escaped) return escaped();
    if (error instanceof Error && error.name === 'ProviderError') return error;
    if (traffic.bytes > maxBytes || proxy.exceeded) return tooLarge();
    // The first navigation can only be refused for the address its host resolves to.
    if (proxy.denied.length > 0 && !traffic.loaded) {
      return new PolicyViolation('The page led to an address that is not allowed');
    }
    return new SourceFailure('UNAVAILABLE', 'The page could not be loaded', {
      impact: 'failure',
      transient: true,
      cause: error,
    });
  }

  async function failOn(page: Page, response: Response): Promise<void> {
    const html = await page.content();
    const failure = failureOf(
      { status: response.status(), headers: await response.allHeaders(), text: () => html },
      clock.now(),
    );
    if (failure !== undefined) throw failure;
  }

  async function load(
    page: Page,
    url: URL,
    request: RenderRequest,
    traffic: Traffic,
    call: RenderCall,
  ) {
    const timeout = () => Math.max(1, call.deadline - clock.now()) + 1000;
    const response = await page.goto(url.href, { waitUntil: 'load', timeout: timeout() });
    if (response === null) throw new Error('No response');
    traffic.loaded = true;
    // Before waiting for content: a refusal page would never contain it.
    await failOn(page, response);
    if (request.waitForSelector !== undefined) {
      await page.waitForSelector(`css=${request.waitForSelector}`, {
        state: 'attached',
        timeout: timeout(),
      });
    }
    const html = await page.content();
    if (Buffer.byteLength(html) > maxResponseBytes) throw tooLarge();
    return { status: response.status(), html };
  }

  return async (request, call) => {
    const url = targetUrl(request.host, request.path, request.query);
    await call.pace(request.host);
    const proxy = await openEgressProxy({
      dialer,
      allowedHosts: call.allowedHosts,
      maxBytes,
      signal: call.signal,
    });
    const traffic: Traffic = {
      requests: 0,
      bytes: 0,
      ads: 0,
      denied: 0,
      escaped: false,
      loaded: false,
    };
    try {
      return await pool.withContext(
        { proxy: { server: proxy.url }, serviceWorkers: 'block', acceptDownloads: false },
        call.signal,
        async (context) => {
          try {
            const page = await prepare(context, traffic, call);
            const rendered = await load(page, url, request, traffic, call);
            // Either may have happened after the page had loaded.
            if (traffic.escaped) throw escaped();
            if (traffic.bytes > maxBytes || proxy.exceeded) throw tooLarge();
            return rendered;
          } catch (error) {
            throw explain(error, traffic, proxy);
          }
        },
      );
    } finally {
      call.onBlocked({ ads: traffic.ads, denied: traffic.denied + proxy.denied.length });
      await proxy.close();
    }
  };
}
