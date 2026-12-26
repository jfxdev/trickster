import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createKeyedDigest } from '../../src/infrastructure/keyed-digest.js';
import { API_KEY } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { createApiHarness, type FakeSource } from '../support/api.js';

const { start, stop, remove } = createApiHarness();
afterEach(stop);
afterAll(remove);

describe('release GUIDs', () => {
  const source = (overrides: Partial<FakeSource> = {}, infoHash: string | null = null) => ({
    id: 'one',
    find: () => ({ items: [fakeRelease('one:1', { infoHash })] }),
    ...overrides,
  });
  async function publicIds(one: FakeSource, env: NodeJS.ProcessEnv = {}) {
    const { application, app } = await start({ sources: [one], env });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/search',
      headers: { 'x-api-key': env['TRICKSTARR_API_KEY'] ?? API_KEY },
      payload: { query: { category: 'movie', title: 'reel' } },
    });
    await application.stop();
    const [item] = response.json<{ items: { guid: string; id: string }[] }>().items;
    if (item === undefined) throw new Error('Nothing found');
    return item;
  }

  it('survive restarts, upgrades and other claims of the source, but not a new API key', async () => {
    const first = await publicIds(source());
    const again = await publicIds(source());
    expect(again.guid).toBe(first.guid);
    expect(again.id).not.toBe(first.id);
    const upgraded = await publicIds(source({ version: '2.0.0' }, 'b'.repeat(40)));
    expect(upgraded.guid).toBe(first.guid);
    const password = await publicIds(source(), {
      TRICKSTARR_PASSWORD: `other ${randomBytes(16).toString('hex')}`,
    });
    expect(password.guid).toBe(first.guid);
    const rotated = await publicIds(source(), {
      TRICKSTARR_API_KEY: randomBytes(24).toString('hex'),
    });
    expect(rotated.guid).not.toBe(first.guid);
  });
});

describe('keyed digest', () => {
  const digest = createKeyedDigest(Buffer.alloc(32, 1));
  it('accepts its own digests in one spelling only', () => {
    const own = digest.of('text');
    expect(digest.matches('text', own)).toBe(true);
    for (const candidate of [own.toUpperCase(), `${own} `, own.slice(2), '', 'x'.repeat(64)]) {
      expect(digest.matches('text', candidate)).toBe(false);
    }
    expect(digest.matches('other', own)).toBe(false);
  });
});
