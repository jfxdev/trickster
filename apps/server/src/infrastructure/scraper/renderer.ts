import type { Clock, RenderedPage, RenderRequest } from '@trickstarr/sdk';
import type { BrowserContext, Page, Request, Response, Route } from 'playwright-core';
import { SourceFailure } from '../../application/network/failure.js';
import type { Attempt } from '../../application/network/governor.js';
import type { AdBlocker } from './ad-blocker.js';
import type { BrowserPool } from './browser-pool.js';
import type { Dialer } from './dialer.js';
import { openEgressProxy, type EgressProxy } from './egress-proxy.js';
import { failureOf } from './outcome.js';
import { isAllowedUrl, isReadMethod, targetUrl } from './target.js';
import type { TlsIdentity } from './tls-identity.js';
import { PolicyViolation } from './violation.js';

export interface RendererOptions {
  readonly pool: BrowserPool;
  readonly dialer: Dialer;
  readonly identity: TlsIdentity;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string | undefined;
  readonly blocker: AdBlocker;
  readonly clock: Clock;
  readonly userAgent: string;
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

// How long to wait for the body of a refusal, which may show that it is a challenge.
const REFUSAL_WAIT_MS = 2000;

interface Traffic {
  /** Requests the page was seen to ask for. The proxy has its own count, which is complete. */
  requests: number;
  bytes: number;
  ads: number;
  denied: number;
  /** Why the render was cut short, if it was. */
  ending: Error | undefined;
  /** The response of the latest document of the top frame. */
  document: Response | undefined;
}

function tooLarge(): SourceFailure {
  return new SourceFailure('UNAVAILABLE', 'The page is too large', { impact: 'failure' });
}

export function createRenderer(options: RendererOptions): Renderer {
  const { pool, dialer, identity, ca, blocker, clock, userAgent } = options;
  const { maxResponseBytes, maxRequests, maxBytes } = options;

  const escaped = () => new PolicyViolation('The page led to a destination that is not allowed');

  function end(context: BrowserContext | undefined, traffic: Traffic, reason: Error): void {
    traffic.ending ??= reason;
    void context?.close().catch(() => undefined);
  }

  function judge(response: Response, text: string): SourceFailure | undefined {
    const answer = { status: response.status(), headers: response.headers(), text: () => text };
    return failureOf(answer, clock.now());
  }

  /** Why the source refused a document, if its status and headers already say that it did. */
  async function refusal(response: Response): Promise<SourceFailure | undefined> {
    const known = judge(response, '');
    if (known === undefined) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(resolve, REFUSAL_WAIT_MS, '');
    });
    const body = await Promise.race([response.text().catch(() => ''), late]);
    clearTimeout(timer);
    return judge(response, body) ?? known;
  }

  async function filter(route: Route, traffic: Traffic, call: RenderCall): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const topNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;

    if (!isAllowedUrl(url, call.allowedHosts) || !isReadMethod(request.method())) {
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
    const isTopDocument = (request: Request) =>
      request.isNavigationRequest() && request.frame() === page.mainFrame();
    page.on('request', (request) => {
      // Unlike routing, this also reports each redirect.
      if (request.redirectedFrom() !== null) traffic.requests += 1;
      if (!isTopDocument(request)) return;
      if (isAllowedUrl(new URL(request.url()), call.allowedHosts)) return;
      // What is left of the page is not what was asked for, so the render ends here.
      end(context, traffic, escaped());
    });
    page.on('response', (response) => {
      const status = response.status();
      if (!isTopDocument(response.request()) || (status >= 300 && status < 400)) return;
      const later = traffic.document !== undefined;
      traffic.document = response;
      if (!later) return;
      // The page moved on by itself. A refusal there ends the render as it would at the start.
      void refusal(response).then((refused) => {
        if (refused !== undefined) end(context, traffic, refused);
      });
    });
    // Counts decoded bytes: the proxy passes on what the source sent, still compressed.
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    session.on('Network.dataReceived', ({ dataLength }) => {
      traffic.bytes += dataLength;
      if (traffic.bytes > maxBytes) end(context, traffic, tooLarge());
    });
    return page;
  }

  /** Explains why a page could not be loaded or read. */
  function explain(error: unknown, traffic: Traffic, proxy: EgressProxy): Error {
    if (traffic.ending !== undefined) return traffic.ending;
    if (error instanceof Error && error.name === 'ProviderError') return error;
    // The first navigation can only be refused for the address its host resolves to.
    if (proxy.denied > 0 && traffic.document === undefined) {
      return new PolicyViolation('The page led to an address that is not allowed');
    }
    return new SourceFailure('UNAVAILABLE', 'The page could not be loaded', {
      impact: 'failure',
      transient: true,
      cause: error,
    });
  }

  /** The markup now in the page, unless the source refused the document it belongs to. */
  async function read(page: Page, traffic: Traffic, first: Response) {
    let source: Response;
    let html: string;
    do {
      source = traffic.document ?? first;
      html = await page.content();
    } while (source !== (traffic.document ?? first));
    const refused = judge(source, html);
    if (refused !== undefined) throw refused;
    return { status: source.status(), html };
  }

  async function load(
    page: Page,
    url: URL,
    request: RenderRequest,
    traffic: Traffic,
    call: RenderCall,
  ) {
    const timeout = () => Math.max(1, call.deadline - clock.now()) + 1000;
    // Only for the headers: a refusal may never finish loading.
    const response = await page.goto(url.href, { waitUntil: 'commit', timeout: timeout() });
    if (response === null) throw new Error('No response');
    const refused = await refusal(response);
    if (refused !== undefined) throw refused;
    await page.waitForLoadState('load', { timeout: timeout() });
    if (request.waitForSelector !== undefined) {
      // Before waiting for content: a challenge page would never contain it.
      await read(page, traffic, response);
      await page.waitForSelector(`css=${request.waitForSelector}`, {
        state: 'attached',
        timeout: timeout(),
      });
    }
    const rendered = await read(page, traffic, response);
    if (Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();
    return rendered;
  }

  return async (request, call) => {
    const url = targetUrl(request.host, request.path, request.query);
    const traffic: Traffic = {
      requests: 0,
      bytes: 0,
      ads: 0,
      denied: 0,
      ending: undefined,
      document: undefined,
    };
    let opened: BrowserContext | undefined;
    const proxy = await openEgressProxy({
      dialer,
      identity,
      ca,
      allowedHosts: call.allowedHosts,
      maxRequests,
      maxBytes,
      signal: call.signal,
      admit: (host, signal) => call.pace(host, signal),
      onExhausted: (reason) => {
        end(opened, traffic, reason);
      },
    });
    try {
      return await pool.withContext(
        {
          proxy: proxy.access(),
          userAgent,
          serviceWorkers: 'block',
          acceptDownloads: false,
        },
        call.signal,
        async (context) => {
          opened = context;
          try {
            const page = await prepare(context, traffic, call);
            const rendered = await load(page, url, request, traffic, call);
            // Either may have happened after the page had loaded.
            if (traffic.ending !== undefined) throw traffic.ending;
            return rendered;
          } catch (error) {
            throw explain(error, traffic, proxy);
          }
        },
      );
    } finally {
      call.onBlocked({ ads: traffic.ads, denied: traffic.denied + proxy.denied });
      await proxy.close();
    }
  };
}
