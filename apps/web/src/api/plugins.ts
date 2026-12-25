// PROVISIONAL types, until #12 exports them from the contract.
import type { PluginsResponseDto } from '@trickster/server/contract';
import { request } from './client.js';

export type LifecycleState =
  'disabled' | 'activation-pending' | 'active' | 'version-pending' | 'draining' | 'stopped';
interface Service {
  state: LifecycleState;
  activeCalls: number;
}
/** What the server knows about the digest and the author of a version, and codes for what it does not. */
interface Evidence {
  integrity: { published: 'verified' | 'absent' | 'unknown'; limitations: string[] };
  publisher: { identity: 'unverified'; limitations: string[] };
}
export type Version = PluginsResponseDto['plugins'][number]['versions'][number] & Evidence;
export type Plugin = Omit<PluginsResponseDto['plugins'][number], 'versions'> &
  Service & { versions: Version[] };
export type RemovedPlugin = PluginsResponseDto['removed'][number] & Service;
export type Plugins = Omit<PluginsResponseDto, 'plugins' | 'removed'> & {
  plugins: Plugin[];
  removed: RemovedPlugin[];
};
export type Source = Version['source'];

export interface Manifest {
  id: string;
  version: string;
  sdk: string;
  categories: string[];
  transports: string[];
  allowedHosts: string[];
  maintainers: { name: string; contact: string | null }[];
  deprecation: { since: string; message: string } | null;
}

export interface Preview {
  source: Source;
  archive: { bytes: number; unpackedBytes: number; entries: number };
  installation: 'new' | 'new-version' | 'installed' | 'conflict';
  plugin: Manifest & { manifestSha256: string; artifactSha256: string };
  integrity: {
    sha256: string;
    sha512: string;
    published: 'verified' | 'absent';
    expected: 'verified' | 'absent';
    limitations: string[];
  };
  publisher: Evidence['publisher'];
  approval: { status: 'required'; archiveDigest: string };
}

/** What to get. A file stays a file, so nothing of it is read into the page. */
export type Selection =
  | { type: 'npm'; package: string; version: string }
  | { type: 'github'; repository: string; tag: string; asset: string }
  | { type: 'local'; file: File };

const upload = (path: string, query: Readonly<Record<string, string>>): string => {
  const text = new URLSearchParams(query).toString();
  return `${path}/upload${text === '' ? '' : `?${text}`}`;
};

export const fetchPlugins = (signal?: AbortSignal) => request<Plugins>('plugins', { signal });

/** The server gets and checks the archive, and keeps nothing. */
export function previewPlugin(
  selection: Selection,
  expectedDigest: string | undefined,
  signal: AbortSignal,
): Promise<Preview> {
  const expected = expectedDigest === undefined ? {} : { expectedDigest };
  return selection.type === 'local'
    ? request(upload('plugin-previews', expected), {
        method: 'POST',
        body: selection.file,
        signal,
      })
    : request('plugin-previews', {
        method: 'POST',
        body: { source: selection, ...expected },
        signal,
      });
}

/** The server gets it again and installs it only if it is the archive with this digest. */
export function installPlugin(
  selection: Selection,
  archiveDigest: string,
  signal: AbortSignal,
): Promise<{ state: Plugins }> {
  return selection.type === 'local'
    ? request(upload('plugin-installations', { archiveDigest, trusted: 'true' }), {
        method: 'POST',
        body: selection.file,
        signal,
      })
    : request('plugin-installations', {
        method: 'POST',
        body: { source: selection, approval: { trusted: true, archiveDigest } },
        signal,
      });
}

const at = (id: string, rest = ''): string => `plugins/${encodeURIComponent(id)}${rest}`;

export const enablePlugin = (id: string) => request<Plugins>(at(id, '/enable'), { method: 'POST' });
export const disablePlugin = (id: string) =>
  request<Plugins>(at(id, '/disable'), { method: 'POST' });
/** Names the version to go back to, so that a request sent twice does not go back and forth. */
export const rollBackPlugin = (id: string, version: string) =>
  request<Plugins>(at(id, '/rollback'), { method: 'POST', body: { version } });
export const removePlugin = (id: string) => request<Plugins>(at(id), { method: 'DELETE' });
export const removeVersion = (id: string, version: string) =>
  request<Plugins>(at(id, `/versions/${encodeURIComponent(version)}`), { method: 'DELETE' });

/** Chooses an installed version. The approval names what the operator has seen of it. */
export const updatePlugin = (id: string, { version, manifestSha256, artifactSha256 }: Version) =>
  request<Plugins>(at(id, '/update'), {
    method: 'POST',
    body: { version, approval: { trusted: true, manifestSha256, artifactSha256 } },
  });
