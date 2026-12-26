import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createGitHub } from '../../scripts/release/github.ts';
import { createRegistry } from '../../scripts/release/registry.ts';

describe('the client for GitHub', () => {
  const client = (answers: (url: string, init: RequestInit) => Response) => {
    const calls: [string, RequestInit][] = [];
    const github = createGitHub({
      api: 'https://api.example',
      repository: 'o/r',
      token: 'secret',
      request: (url, init = {}) => {
        calls.push([url as string, init]);
        return Promise.resolve(answers(url as string, init));
      },
    });
    return { github, calls };
  };

  it('tells "not there" from "not allowed"', async () => {
    const { github, calls } = client((url) =>
      url.endsWith('missing')
        ? new Response('{}', { status: 404 })
        : new Response('no', { status: 403 }),
    );
    expect(await github.get('missing')).toBeUndefined();
    await expect(github.get('secret')).rejects.toMatchObject({ status: 403 });
    await expect(github.send('POST', 'missing', {})).rejects.toMatchObject({ status: 404 });
    expect(calls[0]?.[1].headers).toMatchObject({ authorization: 'Bearer secret' });
  });

  it('reads all pages of a list, up to a limit', async () => {
    const { github, calls } = client((url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return Response.json({ items: Array.from({ length: page < 3 ? 100 : 5 }, () => page) });
    });
    expect(await github.list('things?a=b', { key: 'items' })).toHaveLength(205);
    expect(calls[0]?.[0]).toBe('https://api.example/repos/o/r/things?a=b&per_page=100&page=1');
    expect(await github.list('things', { key: 'items', limit: 100 })).toHaveLength(100);
    await expect(github.list('things')).rejects.toThrow('did not answer with a list');
  });

  it('sends JSON, reads empty answers, and uploads files by name', async () => {
    const { github, calls } = client(() => new Response(null, { status: 204 }));
    expect(await github.send('POST', 'releases', { a: 1 })).toBeUndefined();
    expect(calls[0]?.[1].body).toBe('{"a":1}');
    await github.upload(
      'https://up.example/1/assets{?name,label}',
      'a b.json',
      new Uint8Array([1]),
    );
    expect(calls[1]?.[0]).toBe('https://up.example/1/assets?name=a+b.json');
  });
});

describe('the registry', () => {
  const failure = (stderr: string) =>
    Object.assign(new Error('Command failed'), { stderr: Buffer.from(stderr) });
  const registry = (run: (args: readonly string[]) => string, insecure = false) => {
    const calls: string[] = [];
    return {
      calls,
      port: createRegistry('ghcr.example/o/r', insecure, (args) => {
        calls.push(args.join(' '));
        return Buffer.from(run(args));
      }),
    };
  };

  it('computes digests from the manifest itself', () => {
    const { port, calls } = registry(() => '{}');
    const digest = `sha256:${createHash('sha256').update('{}').digest('hex')}`;
    expect(port.digest('latest')).toBe(digest);
    expect(port.digest(digest)).toBe(digest);
    expect(calls).toEqual([
      'inspect --raw docker://ghcr.example/o/r:latest',
      `inspect --raw docker://ghcr.example/o/r@${digest}`,
    ]);
  });

  it('takes only a clear answer for "there is none"', () => {
    const missing = registry(() => {
      throw failure('reading manifest 2026.12.26 in ghcr.example/o/r: manifest unknown');
    }).port;
    expect(missing.digest('2026.12.26')).toBeUndefined();
    expect(missing.tags()).toEqual([]);
    const shut = registry(() => {
      throw failure('invalid status code from registry 403 (Forbidden)');
    }).port;
    expect(() => shut.digest('2026.12.26')).toThrow('403');
    expect(() => shut.tags()).toThrow('403');
  });

  it('reads tags and labels', () => {
    const Labels = {
      'org.opencontainers.image.version': '2026.12.26',
      'org.opencontainers.image.revision': 'abc',
    };
    const { port } = registry((args) =>
      args.includes('list-tags') ? '{"Tags":["latest"]}' : JSON.stringify({ config: { Labels } }),
    );
    expect(port.tags()).toEqual(['latest']);
    expect(port.labels('sha256:1')).toEqual({ version: '2026.12.26', revision: 'abc' });
    expect(port.archive('a.tar').labels.version).toBe('2026.12.26');
    expect(registry(() => '{}').port.tags()).toEqual([]);
    expect(registry(() => '{}').port.labels('sha256:1')).toEqual({});
  });

  it('reads a configuration as it is', () => {
    const { port, calls } = registry(() => '{ "a": 1 }');
    expect(port.config('sha256:1')).toBe('{ "a": 1 }');
    expect(calls).toEqual(['inspect --config --raw docker://ghcr.example/o/r@sha256:1']);
  });

  it('copies everything and keeps every digest', () => {
    const { port, calls } = registry(() => '', true);
    port.push('a.tar', 'sha256:1');
    port.pushLayout('/layout', 'sha256:1');
    port.tag('sha256:1', 'latest');
    expect(calls).toEqual([
      'copy --quiet --all --preserve-digests --dest-tls-verify=false oci-archive:a.tar docker://ghcr.example/o/r@sha256:1',
      'copy --quiet --all --preserve-digests --dest-tls-verify=false oci:/layout docker://ghcr.example/o/r@sha256:1',
      'copy --quiet --all --preserve-digests --src-tls-verify=false --dest-tls-verify=false docker://ghcr.example/o/r@sha256:1 docker://ghcr.example/o/r:latest',
    ]);
  });
});
