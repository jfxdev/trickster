import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adoptSession, ApiError, request, whenSessionEnds } from '../../src/api/client.js';
import { problem, SIGNED_IN, SIGNED_OUT } from '../support/data.js';
import { fakeServer, json } from '../support/server.js';

const ended = vi.fn<() => void>();
beforeEach(() => {
  whenSessionEnds(ended);
  adoptSession(SIGNED_IN);
});
afterEach(() => {
  adoptSession(SIGNED_OUT);
  ended.mockReset();
  vi.unstubAllGlobals();
});

const failure = async (work: Promise<unknown>): Promise<ApiError> => {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof ApiError)) throw new Error(`unexpected: ${String(error)}`);
  return error;
};

describe('client', () => {
  it('asks the server that the page came from', async () => {
    const server = fakeServer({ 'GET status': { ready: true } });
    await expect(request('status')).resolves.toEqual({ ready: true });
    const [call] = server.calls;
    expect(call?.url).toBe('http://localhost:8080/ui/api/status');
    expect(call?.init).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    expect(call?.init.headers).toEqual({ accept: 'application/json' });
  });

  it('proves with every change that it is the page', async () => {
    const server = fakeServer({
      'POST v1/search': {},
      'DELETE session': () => new Response(null, { status: 204 }),
    });
    await request('v1/search', { method: 'POST', body: { a: 1 } });
    await expect(request('session', { method: 'DELETE' })).resolves.toBeUndefined();
    expect(server.calls.map(({ init }) => init.headers)).toEqual([
      {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-csrf-token': 'token-1',
      },
      { accept: 'application/json', 'x-csrf-token': 'token-1' },
    ]);
  });

  it('passes on what the server says about a failure', async () => {
    const more = { details: ['a'], provider: { id: 'one', version: '1.0.0' }, retryAfterMs: 5 };
    fakeServer({ 'GET status': () => json(problem('RATE_LIMITED', 'Slow', more), 503) });
    expect(await failure(request('status'))).toMatchObject({
      status: 503,
      code: 'RATE_LIMITED',
      message: 'Slow',
      details: ['a'],
      provider: 'one',
      requestId: 'request-1',
      retryAfterMs: 5,
    });
    expect(ended).not.toHaveBeenCalled();
  });

  it.each([
    ['a page of a proxy', () => new Response('<h1>Bad gateway</h1>', { status: 502 })],
    ['other JSON', () => json({ error: 'text' }, 502)],
    ['null', () => json(null, 502)],
  ])('does not show %s', async (_name, answer) => {
    fakeServer({ 'GET status': answer });
    expect(await failure(request('status'))).toMatchObject({
      status: 502,
      code: 'UNEXPECTED_RESPONSE',
      details: [],
    });
  });

  it('says when there is no answer at all', async () => {
    fakeServer({ 'GET status': () => Promise.reject(new TypeError('failed')) });
    expect(await failure(request('status'))).toMatchObject({ status: 0, code: 'UNREACHABLE' });
  });

  it('tells a cancelled request apart from a failed one', async () => {
    fakeServer({ 'GET status': () => new Promise(() => undefined) });
    const controller = new AbortController();
    const work = request('status', { signal: controller.signal });
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reports the end of the session', async () => {
    fakeServer({ 'GET status': () => json(problem('UNAUTHORIZED', 'Sign in'), 401) });
    expect((await failure(request('status'))).status).toBe(401);
    expect(ended).toHaveBeenCalledOnce();
  });

  describe('after another tab has signed in', () => {
    const search = { method: 'POST', body: {} } as const;
    const accept = (token: string) => (call: { init: RequestInit }) =>
      (call.init.headers as Record<string, string>)['x-csrf-token'] === token
        ? json({ found: true })
        : json(problem('FORBIDDEN', 'No token'), 403);

    it('fetches the new token and tries once more', async () => {
      const server = fakeServer({
        'POST v1/search': accept('token-2'),
        'GET session': { ...SIGNED_IN, csrfToken: 'token-2' },
      });
      await expect(request('v1/search', search)).resolves.toEqual({ found: true });
      expect(server.calls).toHaveLength(3);
    });

    it.each([
      ['the token is the same', SIGNED_IN],
      ['there is no session', SIGNED_OUT],
    ])('gives up if %s', async (_name, state) => {
      const server = fakeServer({ 'POST v1/search': accept('other'), 'GET session': state });
      expect((await failure(request('v1/search', search))).code).toBe('FORBIDDEN');
      expect(server.to('POST v1/search')).toHaveLength(1);
    });
  });
});
