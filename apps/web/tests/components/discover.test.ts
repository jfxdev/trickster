import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetSearch } from '../../src/discovery/search.js';
import { problem, provider, release, report, results, SIGNED_IN } from '../support/data.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

const SEARCH = 'POST v1/search';
let server: ReturnType<typeof fakeServer>;
let page: Page;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET v1/providers': {
      providers: [
        provider('archive', { categories: ['movie', 'series'] }),
        provider('arcade', { categories: ['game'], health: 'rate-limited' }),
        provider('commons', { categories: ['movie', 'game'] }),
      ],
    },
    [SEARCH]: results([release('Paper')]),
  });
  await refreshSession();
  page = await openApp();
});
afterEach(async () => {
  await closeAll();
  forgetSearch();
  vi.unstubAllGlobals();
});

async function find(title = 'paper'): Promise<void> {
  await page.fill('Title', title);
  await page.submit();
}
const bodies = () => server.to(SEARCH).map(({ body }) => body);
const status = () => page.one('[role="status"]').textContent;

describe('searching', () => {
  it('starts with nothing but the question', () => {
    expect(page.text()).toContain('Less weight. More wit.');
    expect((document.activeElement as HTMLInputElement).type).toBe('search');
    expect(server.to(SEARCH)).toHaveLength(0);
  });

  it('shows what was found', async () => {
    server.routes[SEARCH] = results([
      release('Paper', {
        sizeBytes: 1_460_000_000,
        seeders: 1204,
        stale: true,
        identity: {
          status: 'verified',
          infoHash: 'a'.repeat(40),
          infoHashes: { v1: 'a'.repeat(40), v2: null },
          basis: 'torrent',
          verifiedAt: '2026-01-01T10:00:00.000Z',
        },
        alternatives: [release('Paper'), release('Paper')],
      }),
      release('<img src=x onerror=alert(1)>'),
    ]);
    await find();
    expect(bodies()).toEqual([{ query: { category: 'movie', title: 'paper', pageSize: 25 } }]);
    const [first, second] = page.all('ol > li');
    expect(first?.textContent).toContain('1.46 GB');
    expect(first?.textContent).toContain('1,204 seeders');
    expect(first?.textContent).toContain('+2 sources');
    expect(first?.textContent).toContain('Verified');
    expect(first?.textContent).toContain('Older result');
    expect(second?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(second?.textContent).toContain('— seeders');
    expect(page.all('img')).toHaveLength(0);
    expect(status()).toBe('Page 1, 2 results');
    // The search is nobody else's business.
    expect(page.router.currentRoute.value.fullPath).toBe('/');
    expect(document.title).not.toContain('paper');
  });

  it('is still there after a look at another page', async () => {
    await find();
    await page.click('Diagnostics');
    await page.click('Discover');
    expect(page.all('ol > li')).toHaveLength(1);
    expect(server.to(SEARCH)).toHaveLength(1);
  });

  it('says what is missing instead of asking', async () => {
    await page.submit();
    expect(page.text()).toContain('Enter a title');
    expect(server.to(SEARCH)).toHaveLength(0);
    const field = document.activeElement;
    expect(field?.getAttribute('aria-invalid')).toBe('true');
    const hint = document.getElementById(field?.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('Enter a title');
  });

  it('opens the filters if one of them is wrong', async () => {
    await page.fill('Year', 'soon');
    expect(page.button('Filters 1 set').getAttribute('aria-expanded')).toBe('false');
    await find();
    expect(page.button('Filters 1 set').getAttribute('aria-expanded')).toBe('true');
    expect((document.activeElement as HTMLInputElement).value).toBe('soon');
    expect(page.text()).toContain('A year from 1870 to 2200');
    await page.fill('Other titles, one per line', Array.from({ length: 11 }, String).join('\n'));
    await page.submit();
    expect(page.text()).toContain('At most 10 titles');
  });

  it('can be cancelled, which the server notices', async () => {
    server.routes[SEARCH] = () => pending().promise;
    await find();
    expect(status()).toBe('Searching');
    await page.click('Cancel');
    expect(server.to(SEARCH)[0]?.init.signal?.aborted).toBe(true);
    expect(page.text()).toContain('Less weight. More wit.');
    expect(page.all('[role="alert"]')).toHaveLength(0);
  });

  it('shows only the answer to the latest question', async () => {
    const [slow, fast] = [pending(), pending()];
    server.routes[SEARCH] = () => slow.promise;
    await find('first');
    server.routes[SEARCH] = () => fast.promise;
    await page.fill('Title', 'second');
    await page.submit();
    fast.resolve(json(results([release('Second')])));
    slow.resolve(json(results([release('First')])));
    await settle();
    expect(page.text()).toContain('Second');
    expect(page.text()).not.toContain('First');
  });

  it('explains a failure and tries again', async () => {
    server.routes[SEARCH] = () => json(problem('OVERLOADED', 'Too much to do'), 503);
    await find();
    expect(page.one('[role="alert"]').textContent).toContain('The server is busy');
    expect(page.text()).toContain('request request-1');
    server.routes[SEARCH] = results([release('Paper')]);
    await page.click('Search again');
    expect(page.all('[role="alert"]')).toHaveLength(0);
    expect(page.all('ol > li')).toHaveLength(1);
  });
});

describe('filters', () => {
  it('offers the fields and providers of the category', async () => {
    const names = () => page.all('.providers .mono').map(({ textContent }) => textContent);
    expect(names()).toEqual(['archive', 'commons']);
    await page.click('Games');
    expect(names()).toEqual(['arcade', 'commons']);
    expect(page.text()).toContain('rate limited');
    await page.fill('Platform', 'Linux');
    await page.fill('Edition', 'Gold');
    await page.fill('Results per page', '50');
    await page.click('commons');
    await find();
    expect(bodies()).toEqual([
      {
        query: { category: 'game', title: 'paper', pageSize: 50 },
        providers: ['commons'],
        preferences: { platform: 'Linux', edition: 'Gold' },
      },
    ]);
  });

  it('drops chosen providers that the new category does not have', async () => {
    await page.click('archive');
    await page.click('commons');
    expect(page.button('Filters 1 set')).toBeDefined();
    await page.click('Games');
    await page.click('Movies');
    await find();
    expect(bodies()).toMatchObject([{ providers: ['commons'] }]);
  });

  it('searches for an episode', async () => {
    await page.click('Series');
    await page.fill('Season', '1');
    await page.fill('Episode', '2');
    await page.fill('Language', 'pt-br');
    await page.click('Only providers that search by these filters themselves');
    await find();
    expect(bodies()).toMatchObject([
      {
        query: { season: 1, episode: 2, language: 'pt-BR' },
        requires: ['season', 'episode', 'language'],
      },
    ]);
  });

  it('works without knowing the providers', async () => {
    await closeAll();
    server.routes['GET v1/providers'] = () => json(problem('INTERNAL', 'Broken'), 500);
    await refreshSession();
    page = await openApp();
    expect(page.all('.providers')).toHaveLength(0);
    expect(page.all('[role="alert"]')).toHaveLength(0);
    await find();
    expect(page.all('ol > li')).toHaveLength(1);
  });
});

describe('results', () => {
  it('says which providers failed, and why', async () => {
    server.routes[SEARCH] = results([release('Paper')], {
      partial: true,
      stale: true,
      providers: [
        report('archive', { truncated: 'depth-limit' }),
        report('commons', { status: 'stale' }),
        report('moody', {
          status: 'failed',
          releases: 0,
          error: { code: 'RATE_LIMITED', message: 'Slow down', retryAfterMs: 90_000 },
        }),
      ],
    });
    await find();
    const reports = page.one<HTMLDetailsElement>('details');
    expect(reports.open).toBe(true);
    expect(reports.textContent).toContain('Partial results.');
    expect(reports.textContent).toContain('2 of 3 providers answered, some with older results');
    expect(reports.textContent).toContain('The limit for pages of one source was reached');
    expect(reports.textContent).toContain('(RATE_LIMITED)');
    expect(reports.textContent).toContain('try again in 2 min');
  });

  it('keeps quiet if everybody answered', async () => {
    await find();
    expect(page.one<HTMLDetailsElement>('details').open).toBe(false);
    expect(page.text()).toContain('1 of 1 provider answered');
  });

  it.each([
    ['nobody was asked', { providers: [] }, 'Nobody to ask.'],
    ['nothing was found', {}, 'No provider found a match'],
    ['some failed', { partial: true }, 'not every provider could answer'],
    [
      'the next page may have more',
      { nextCursor: 'next', providers: [report('archive', { releases: 0, hasMore: true })] },
      'The next one may have more.',
    ],
    [
      'only a failed provider remains',
      {
        nextCursor: 'next',
        partial: true,
        providers: [report('archive', { status: 'failed', releases: 0, hasMore: true })],
      },
      'The next page asks them again.',
    ],
  ])('explains an empty list if %s', async (_name, more, text) => {
    server.routes[SEARCH] = results([], more);
    await find();
    expect(page.text()).toContain(text);
  });

  it('turns pages, and asks for each only once', async () => {
    server.routes[SEARCH] = ({ body }: { body: unknown }) =>
      json(
        (body as { cursor?: string }).cursor === 'next'
          ? results([release('Second')])
          : results([release('First')], { nextCursor: 'next' }),
      );
    await find();
    expect(page.button('Previous').disabled).toBe(true);
    // The next page belongs to the search that was sent, not to what the form says now.
    await page.fill('Title', 'something else');
    await page.click('Next');
    expect(page.text()).toContain('Second');
    expect(page.text()).toContain('Page 2');
    expect(page.button('Next').disabled).toBe(true);
    expect(document.activeElement).toBe(page.one('.results'));
    await page.click('Previous');
    expect(page.text()).toContain('First');
    await page.click('Next');
    expect(bodies()).toMatchObject([
      { query: { title: 'paper' } },
      { query: { title: 'paper' }, cursor: 'next' },
    ]);
  });

  it('keeps the page if the next one fails', async () => {
    server.routes[SEARCH] = results([release('First')], { nextCursor: 'next' });
    await find();
    server.routes[SEARCH] = () => json(problem('EXPIRED_CURSOR', 'The cursor has expired'), 410);
    await page.click('Next');
    expect(page.text()).toContain('These results have expired');
    expect(page.text()).toContain('First');
    expect(page.text()).toContain('Page 1');
  });

  it('is walked through with j and k', async () => {
    server.routes[SEARCH] = results(['a', 'b', 'c'].map((name) => release(name)));
    await find();
    (document.activeElement as HTMLElement).blur();
    const focused = () => document.activeElement?.querySelector('.name')?.textContent;
    const seen: unknown[] = [];
    for (const key of ['j', 'j', 'j', 'j', 'k', 'k', 'k']) {
      await page.press(key);
      seen.push(focused());
    }
    expect(seen).toEqual(['a', 'b', 'c', 'c', 'b', 'a', 'a']);
  });

  it('is gone after signing out', async () => {
    await find();
    server.routes['DELETE session'] = () => new Response(null, { status: 204 });
    await page.click('Sign out');
    server.routes['POST session'] = SIGNED_IN;
    await page.fill('Password', 'the password');
    await page.submit();
    expect(page.text()).toContain('Less weight. More wit.');
    expect(page.one<HTMLInputElement>('input[type="search"]').value).toBe('');
  });
});
