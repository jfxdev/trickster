import type {
  LimitationDto,
  PluginDto,
  PluginInstallationDto,
  PluginInstallationRequestDto,
  PluginPreviewDto,
  PluginPreviewRequestDto,
  PluginRollbackRequestDto,
  PluginsResponseDto,
  PluginUpdateRequestDto,
  UploadInstallationQueryDto,
  UploadPreviewQueryDto,
} from '@trickstarr/server/contract';
import { request } from './client.js';

export { fetchPlugins } from './endpoints.js';

export type Limitation = LimitationDto;
export type Plugin = PluginDto;
export type Plugins = PluginsResponseDto;
export type Version = Plugin['versions'][number];
export type Source = Version['source'];
export type Preview = PluginPreviewDto;
export type Manifest = Preview['plugin'];

/** What to get. A file stays a file, so nothing of it is read into the page. */
export type Selection = PluginPreviewRequestDto['source'] | { type: 'local'; file: File };

const upload = (
  path: string,
  query: UploadPreviewQueryDto | UploadInstallationQueryDto,
): string => {
  const text = new URLSearchParams({ ...query }).toString();
  return `${path}/upload${text === '' ? '' : `?${text}`}`;
};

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
        body: { source: selection, ...expected } satisfies PluginPreviewRequestDto,
        signal,
      });
}

/** The server gets it again and installs it only if it is the archive with this digest. */
export function installPlugin(
  selection: Selection,
  archiveDigest: string,
  signal: AbortSignal,
): Promise<PluginInstallationDto> {
  return selection.type === 'local'
    ? request(upload('plugin-installations', { archiveDigest, trusted: 'true' }), {
        method: 'POST',
        body: selection.file,
        signal,
      })
    : request('plugin-installations', {
        method: 'POST',
        body: {
          source: selection,
          approval: { trusted: true, archiveDigest },
        } satisfies PluginInstallationRequestDto,
        signal,
      });
}

const at = (id: string, rest = ''): string => `plugins/${encodeURIComponent(id)}${rest}`;

export const enablePlugin = (id: string) => request<Plugins>(at(id, '/enable'), { method: 'POST' });
export const disablePlugin = (id: string) =>
  request<Plugins>(at(id, '/disable'), { method: 'POST' });
/** Names the version to go back to, so that a request sent twice does not go back and forth. */
export const rollBackPlugin = (id: string, version: string) =>
  request<Plugins>(at(id, '/rollback'), {
    method: 'POST',
    body: { version } satisfies PluginRollbackRequestDto,
  });
export const removePlugin = (id: string) => request<Plugins>(at(id), { method: 'DELETE' });
export const removeVersion = (id: string, version: string) =>
  request<Plugins>(at(id, `/versions/${encodeURIComponent(version)}`), { method: 'DELETE' });

/** Chooses an installed version. The approval names what the operator has seen of it. */
export const updatePlugin = (id: string, { version, manifestSha256, artifactSha256 }: Version) =>
  request<Plugins>(at(id, '/update'), {
    method: 'POST',
    body: {
      version,
      approval: { trusted: true, manifestSha256, artifactSha256 },
    } satisfies PluginUpdateRequestDto,
  });
