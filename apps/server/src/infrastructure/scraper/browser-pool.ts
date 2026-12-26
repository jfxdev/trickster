import { ProviderError } from '@trickstarr/sdk';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
} from 'playwright-core';

export interface BrowserPoolOptions {
  /** The server's environment. Only what a browser needs is passed on, never secrets. */
  readonly env: NodeJS.ProcessEnv;
  /** Pin of the key that every egress proxy presents. The browser trusts it whatever its name. */
  readonly trustedKey: string;
  /** Extra switches. For tests only. */
  readonly args?: readonly string[];
  readonly onLaunchFailure?: (error: Error) => void;
}

export interface BrowserPool {
  /** Runs `use` in a new context, which is closed afterwards and when the signal aborts. */
  withContext<T>(
    options: BrowserContextOptions,
    signal: AbortSignal,
    use: (context: BrowserContext) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}

const BROWSER_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'] as const;

const ARGS = [
  '--disable-quic',
  // Every lookup belongs to the egress proxy.
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/** Nothing listens here: traffic that belongs to no context goes nowhere. */
const NO_ROUTE = 'http://127.0.0.1:9';

function unavailable(cause: unknown): ProviderError {
  return new ProviderError('UNAVAILABLE', 'The browser is not available', { cause });
}

/** Waits for `work` no longer than the caller does. The work itself goes on. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
    if (signal.aborted) onAbort();
  });
}

/** One lazily started, sandboxed Chromium, replaced if it dies. */
export function createBrowserPool(options: BrowserPoolOptions): BrowserPool {
  let current: Promise<Browser> | undefined;
  let closed = false;

  const environment = Object.fromEntries(
    BROWSER_ENV.flatMap((name) => {
      const value = options.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );

  async function launch(): Promise<Browser> {
    try {
      const browser = await chromium.launch({
        // Never configurable: untrusted pages are only opened inside the sandbox.
        chromiumSandbox: true,
        // Signals belong to the server's own shutdown.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        env: environment,
        proxy: { server: NO_ROUTE },
        args: [
          ...ARGS,
          `--ignore-certificate-errors-spki-list=${options.trustedKey}`,
          ...(options.args ?? []),
        ],
      });
      browser.once('disconnected', () => {
        current = undefined;
      });
      return browser;
    } catch (error) {
      current = undefined;
      options.onLaunchFailure?.(error as Error);
      throw unavailable(error);
    }
  }

  return {
    withContext: async (contextOptions, signal, use) => {
      if (closed) throw unavailable(undefined);
      signal.throwIfAborted();
      current ??= launch();
      const browser = await unlessAborted(current, signal);
      const opening = browser.newContext(contextOptions).catch((error: unknown) => {
        throw unavailable(error);
      });
      const context = await unlessAborted(opening, signal).catch((error: unknown) => {
        // It may still arrive, and nothing else would close it.
        void opening.then((late) => late.close()).catch(() => undefined);
        throw error;
      });
      // Memoized: a second `close` on a closing context returns before it has closed.
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= context.close().catch(() => undefined));
      const onAbort = () => void close();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        signal.throwIfAborted();
        return await use(context);
      } finally {
        signal.removeEventListener('abort', onAbort);
        await close();
      }
    },
    close: async () => {
      closed = true;
      const browser = await current?.catch(() => undefined);
      await browser?.close();
    },
  };
}
