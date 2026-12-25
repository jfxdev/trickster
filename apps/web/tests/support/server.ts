import { vi } from 'vitest';

type Answer = Response | Promise<Response>;
interface Call {
  readonly name: string;
  readonly url: string;
  readonly init: RequestInit;
  readonly body: unknown;
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * Answers the requests of the page. A route is named like `POST v1/search` and gives a body, or a function
 * for anything else. Requests without a route fail the test.
 */
export function fakeServer(initial: Readonly<Record<string, unknown>> = {}) {
  const routes: Record<string, unknown> = { ...initial };
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (url: URL, init: RequestInit = {}): Promise<Response> => {
    const path = url.href.replace('http://localhost:8080/ui/api/', '');
    const name = `${init.method ?? 'GET'} ${path}`;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { name, url: url.href, init, body };
    calls.push(call);
    const { signal } = init;
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
      if (!(name in routes)) throw new Error(`No route for ${name}`);
      const route = routes[name];
      const answer =
        typeof route === 'function' ? (route as (call: Call) => Answer)(call) : json(route);
      Promise.resolve(answer).then(resolve, reject);
    });
  });
  return {
    calls,
    routes,
    to: (name: string) => calls.filter((call) => call.name === name),
  };
}

/** An answer that a test gives when it wants to. */
export function pending() {
  let resolve: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: (response: Response) => {
      resolve(response);
    },
  };
}
