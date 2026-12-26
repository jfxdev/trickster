import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseDto, ResolutionDto } from '@trickstarr/server/contract';
import { forgetSearch } from '../../src/discovery/search.js';
import { problem, provider, release, resolution, results, SIGNED_IN } from '../support/data.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

const RESOLVE = 'POST v1/releases/id%20of%20Paper/resolve';
let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET v1/providers': { providers: [provider('archive')] },
    [RESOLVE]: resolution(),
  });
  await refreshSession();
});
afterEach(async () => {
  await closeAll();
  forgetSearch();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(item: Partial<ReleaseDto> = {}): Promise<Page> {
  server.routes['POST v1/search'] = results([release('Paper', item)]);
  const page = await openApp();
  await page.fill('Title', 'paper');
  await page.submit();
  page.one('ol button').click();
  await settle();
  return page;
}
const panel = (page: Page) => page.one('[role="dialog"]');

describe('details of a release', () => {
  it('shows everything with its origin, and loads nothing from elsewhere', async () => {
    const page = await open({
      metadata: {
        name: 'Paper',
        description: 'A <b>story</b>',
        bio: 'Background',
        releaseDate: '2020-02-01',
        attributes: {
          year: 2020,
          quality: '1080p',
          genres: ['Drama'],
          artworkUrl: 'https://elsewhere.example/a.png',
          'archive.shelf': { row: 3 },
        },
      },
      provenance: {
        releaseDate: 'source',
        'attributes.year': 'source',
        'attributes.quality': 'inferred',
      },
      identity: { status: 'declared', infoHash: 'f'.repeat(40) },
      seeders: 5,
      relevance: { score: 700, signals: { titleSimilarity: 0.5, seeders: null } as never },
    });
    const { textContent } = panel(page);
    expect(textContent).toContain('A <b>story</b>');
    expect(textContent).toContain('Background');
    expect(textContent).toContain('https://elsewhere.example/a.png');
    expect(textContent).toContain('{"row":3}');
    expect(textContent).toContain('f'.repeat(40));
    expect(textContent).toContain('Relevance 700 of 1000');
    expect(textContent).toContain('50%');
    expect(textContent).toContain('not stated');
    expect(textContent).toContain('It does not say that its content is safe');
    const origins = page
      .all('[role="dialog"] .origin')
      .map((element) => element.textContent.trim());
    expect(origins).toEqual([
      'inferred by the provider',
      'origin unknown',
      'origin unknown',
      'origin unknown',
    ]);
    expect(page.all('img, iframe, [style*="url"]')).toHaveLength(0);
    expect(page.all('[role="dialog"] a')).toHaveLength(0);
  });

  it('is a dialog that closes', async () => {
    const page = await open();
    const dialog = panel(page);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const title = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '');
    expect(title?.textContent).toBe('Paper');
    await page.click('Close');
    expect(page.all('[role="dialog"]')).toHaveLength(0);
  });

  it('gives the focus back to the row', async () => {
    server.routes['POST v1/search'] = results([release('Paper')]);
    const page = await openApp();
    await page.fill('Title', 'paper');
    await page.submit();
    const row = page.one('ol button');
    row.focus();
    row.click();
    await settle();
    await page.click('Close');
    expect(document.activeElement).toBe(row);
  });
});

describe('resolution', () => {
  it('happens on demand, and shows the magnet link', async () => {
    const page = await open();
    expect(server.to(RESOLVE)).toHaveLength(0);
    await page.click('Get the artifact');
    expect(server.to(RESOLVE)).toHaveLength(1);
    const uri = `magnet:?xt=urn:btih:${'a'.repeat(40)}`;
    expect(page.one<HTMLTextAreaElement>('[role="dialog"] textarea').value).toBe(uri);
    expect(page.link('Open in your client').getAttribute('href')).toBe(uri);
  });

  it('copies the link, or helps to do so', async () => {
    const page = await open();
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await page.click('Get the artifact');
    await page.click('Copy');
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^magnet:/));
    expect(page.text()).toContain('Copied.');
    writeText.mockRejectedValue(new Error('not allowed'));
    await page.click('Copy');
    expect(page.text()).toContain('press Ctrl+C');
  });

  it('opens nothing but magnet links', async () => {
    const { artifact } = resolution();
    server.routes[RESOLVE] = resolution({
      artifact: { ...artifact, uri: 'javascript:alert(1)' } as ResolutionDto['artifact'],
    });
    const page = await open();
    await page.click('Get the artifact');
    expect(page.text()).toContain('Magnet link');
    expect(page.all('[role="dialog"] a')).toHaveLength(0);
  });

  it('saves torrent metadata under a safe name', async () => {
    const { artifact } = resolution();
    server.routes[RESOLVE] = resolution({
      artifact: {
        ...artifact,
        type: 'torrent',
        contentBase64: btoa('d4:infoe'),
        sizeBytes: 8,
        expiresAt: '2026-01-01T10:00:00.000Z',
        metadata: { ...artifact.metadata, name: '../Paper: 1' },
      } as unknown as ResolutionDto['artifact'],
    });
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return 'blob:made-here';
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue();
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const page = await open();
    await page.click('Get the artifact');
    expect(page.text()).toContain('8 B of torrent metadata');
    expect(page.text()).toContain('Expires');
    await page.click('Save .torrent');
    expect(names).toEqual(['Paper 1.torrent']);
    await expect(blobs[0]?.text()).resolves.toBe('d4:infoe');
    expect(revoke).toHaveBeenCalledWith('blob:made-here');
  });

  it('says where the search and the artifact differ', async () => {
    server.routes[RESOLVE] = resolution({
      searchMetadata: 'unavailable',
      omitted: ['attributes.huge'],
      conflicts: [
        { field: 'attributes.year', used: 'search', other: { value: 1999, provenance: 'source' } },
        { field: 'name', used: 'resolution', other: { value: 'X', provenance: 'unknown' } },
      ],
    } as unknown as Partial<ResolutionDto>);
    const page = await open();
    await page.click('Get the artifact');
    const text = page.text();
    expect(text).toContain('attributes.year: the value of the search is used.');
    expect(text).toContain('name: the value of the artifact is used.');
    expect(text).toContain('“1999”');
    expect(text).toContain('no longer available, for example after a restart');
    expect(text).toContain('Too large to keep: attributes.huge');
  });

  it('tries again after a failure', async () => {
    const more = { provider: { id: 'archive', version: '1.0.0' }, details: ['tracker'] };
    server.routes[RESOLVE] = () => json(problem('INVALID_ARTIFACT', 'Refused', more), 502);
    const page = await open();
    await page.click('Get the artifact');
    expect(page.text()).toContain('The artifact was refused');
    expect(page.text()).toContain('Provider: archive');
    server.routes[RESOLVE] = resolution();
    await page.click('Try again');
    expect(page.text()).toContain('Magnet link');
  });

  it('offers a new search if the reference has expired', async () => {
    server.routes[RESOLVE] = () => json(problem('EXPIRED_REFERENCE', 'Expired'), 410);
    const page = await open();
    await page.click('Get the artifact');
    await page.click('Search again');
    expect(server.to('POST v1/search')).toHaveLength(2);
    expect(page.all('[role="dialog"]')).toHaveLength(0);
  });

  it('asks the source that was chosen, and forgets the result of another', async () => {
    const other = release('Paper', {
      id: 'other',
      guid: 'other',
      provider: { id: 'commons', version: '1.0.0' },
      stale: true,
    });
    server.routes['POST v1/releases/other/resolve'] = () => pending().promise;
    const page = await open({ alternatives: [other] });
    expect(page.text()).toContain('Same content, 2 sources');
    await page.click('Get the artifact');
    page.one('input[name="source"][value="other"]').click();
    await settle();
    expect(page.text()).not.toContain('Magnet link');
    await page.click('Get the artifact');
    expect(page.button('Asking commons…').disabled).toBe(true);
    // Closing the panel stops the server, too.
    await page.click('Close');
    const [call] = server.to('POST v1/releases/other/resolve');
    expect(call?.init.signal?.aborted).toBe(true);
  });
});
