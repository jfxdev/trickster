import type { LightMyRequestResponse } from 'fastify';
import type {
  ApiErrorBody,
  PluginDto,
  PluginInstallationDto,
  PluginPreviewDto,
  PluginsResponseDto,
} from '../../src/contract.js';
import { basic, createApiHarness, type ApiOptions } from './api.js';
import { dataDirectory } from './plugin-store.js';
import { signedIn, uiDirectory } from './ui.js';

export type Access = 'password' | 'session';
/** Against requests from other sites, for whoever has the password. */
export const CSRF = { 'x-trickstarr-csrf': '1' };
export const GZIP = { 'content-type': 'application/gzip' };

export const codeOf = (response: Pick<LightMyRequestResponse, 'json'>): string =>
  response.json<ApiErrorBody>().error.code;

/** The approval that an update needs, from what the API itself shows. */
export function approvalOf(plugin: PluginDto, version: string) {
  const found = plugin.versions.find((entry) => entry.version === version);
  if (found === undefined) throw new Error(`${version} is not installed`);
  const { manifestSha256, artifactSha256 } = found;
  return { trusted: true, manifestSha256, artifactSha256 };
}

/** A server with a plugin store, and an operator who uses one of the two doors to it. */
export function createAdminHarness() {
  const harness = createApiHarness();
  const files = uiDirectory();
  let data = dataDirectory();

  /** Starts a server. The one before has to be stopped, as a restart does. */
  const start = async (options: ApiOptions = {}, access: Access = 'password') => {
    const started = await harness.start({
      uiDirectory: files.directory,
      ...options,
      env: { TRICKSTARR_PLUGIN_MODE: 'managed', TRICKSTARR_DATA_DIR: data.root, ...options.env },
    });
    const { app } = started;
    const root = access === 'password' ? '/admin/v1' : '/ui/api';
    const session = access === 'session' ? await signedIn(app) : undefined;
    const read = session?.read ?? basic();
    const write = session?.write ?? { ...basic(), ...CSRF };
    const send = (
      method: 'GET' | 'POST' | 'DELETE',
      path: string,
      payload?: string | object,
      headers: Readonly<Record<string, string>> = method === 'GET' ? read : write,
    ) =>
      app.inject({
        method,
        url: `${root}${path}`,
        headers,
        ...(payload === undefined ? {} : { payload }),
      });
    const upload = (path: string, archive: Uint8Array) =>
      send('POST', path, Buffer.from(archive), { ...write, ...GZIP });

    /** Previews and installs an archive as an operator does, with the digest that the preview shows. */
    const install = async (archive: Uint8Array) => {
      const preview = await upload('/plugin-previews/upload', archive);
      const { approval } = preview.json<PluginPreviewDto>();
      const query = new URLSearchParams({
        archiveDigest: approval.archiveDigest,
        trusted: 'true',
      });
      const response = await upload(`/plugin-installations/upload?${query.toString()}`, archive);
      if (response.statusCode !== 200) throw new Error(response.body);
      return response.json<PluginInstallationDto>();
    };
    return {
      ...started,
      root,
      read,
      write,
      send,
      upload,
      install,
      state: async () => (await send('GET', '/plugins')).json<PluginsResponseDto>(),
    };
  };

  return {
    start,
    restart: async (...options: Parameters<typeof start>) => {
      await harness.stop();
      return start(...options);
    },
    data: () => data,
    reset: async () => {
      await harness.stop();
      data.remove();
      data = dataDirectory();
    },
    remove: () => {
      harness.remove();
      files.remove();
      data.remove();
    },
  };
}
