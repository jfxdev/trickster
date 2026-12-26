// What the release needs from the REST API of GitHub, and nothing else.

export interface GitHubOptions {
  readonly api?: string;
  readonly repository: string;
  readonly token?: string | undefined;
  readonly request?: typeof fetch;
}

export interface GitHubClient {
  /** The parsed answer, or `undefined` for 404. Everything else that is not a success throws. */
  get(path: string): Promise<unknown>;
  send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<unknown>;
  /** All entries of a list, up to `limit`. `key` names the list if the answer is an object. */
  list(
    path: string,
    options?: { readonly key?: string; readonly limit?: number },
  ): Promise<unknown[]>;
  upload(url: string, name: string, content: Uint8Array): Promise<void>;
}

const PAGE = 100;

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export function createGitHub(options: GitHubOptions): GitHubClient {
  const { api = 'https://api.github.com', repository, token, request = fetch } = options;
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'trickstarr-release',
    'x-github-api-version': '2022-11-28',
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  };

  async function call(method: string, url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await request(url, {
      ...init,
      method,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 404 && method === 'GET') return undefined;
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubError(
        response.status,
        `${method} ${new URL(url).pathname} answered ${String(response.status)}: ${text.slice(0, 300)}`,
      );
    }
    return text === '' ? undefined : (JSON.parse(text) as unknown);
  }
  const address = (path: string) => `${api}/repos/${repository}/${path}`;

  return {
    get: (path) => call('GET', address(path)),
    send: (method, path, body) =>
      call(method, address(path), {
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    async list(path, { key, limit = 1000 } = {}) {
      const found: unknown[] = [];
      for (let page = 1; found.length < limit; page += 1) {
        const joint = path.includes('?') ? '&' : '?';
        const query = `per_page=${String(PAGE)}&page=${String(page)}`;
        const answer = await call('GET', address(`${path}${joint}${query}`));
        const entries = key === undefined ? answer : (answer as Record<string, unknown>)[key];
        if (!Array.isArray(entries)) throw new Error(`${path} did not answer with a list`);
        found.push(...(entries as unknown[]));
        if (entries.length < PAGE) break;
      }
      return found.slice(0, limit);
    },
    async upload(url, name, content) {
      const target = new URL(url.replace(/\{.*\}$/, ''));
      target.searchParams.set('name', name);
      await call('POST', target.href, {
        headers: { 'content-type': 'application/octet-stream' },
        body: content as BodyInit,
      });
    },
  };
}
