import type {
  PluginPreflightDto,
  DiagnosticRequestDto,
  DiagnosticResultDto,
  DiagnosticStatusDto,
  PluginsResponseDto,
  ProvidersResponseDto,
  ResolutionDto,
  SearchRequestDto,
  SearchResponseDto,
  ServiceStatusDto,
} from '@trickstarr/server/contract';
import { request } from './client.js';

export type Provider = ProvidersResponseDto['providers'][number];
export type ProviderReport = SearchResponseDto['providers'][number];
export type Category = Provider['categories'][number];

export const fetchStatus = (signal?: AbortSignal) =>
  request<ServiceStatusDto>('status', { signal });

export const fetchPlugins = (signal?: AbortSignal) =>
  request<PluginsResponseDto>('plugins', { signal });

export const fetchProviders = async (signal?: AbortSignal): Promise<readonly Provider[]> =>
  (await request<ProvidersResponseDto>('v1/providers', { signal })).providers;

export const search = (body: SearchRequestDto, signal?: AbortSignal) =>
  request<SearchResponseDto>('v1/search', { method: 'POST', body, signal });

export const resolveRelease = (id: string, signal?: AbortSignal) =>
  request<ResolutionDto>(`v1/releases/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    signal,
  });

export const preflightPlugins = () => request<PluginPreflightDto>('plugins/maintenance/preflight');

export const restorePlugins = (backup: File) =>
  request<undefined>('plugins/maintenance/restore?trusted=true', {
    method: 'POST',
    body: backup,
    blobType: 'application/octet-stream',
  });

export const PLUGIN_BACKUP_URL = new URL('api/plugins/maintenance/backup', document.baseURI).href;

export const migratePlugins = () =>
  request<undefined>('plugins/maintenance/migrate', { method: 'POST' });

const diagnosticPath = (id: string) => `diagnostics/${encodeURIComponent(id)}`;
export const inspectProvider = (id: string, signal: AbortSignal) =>
  request<DiagnosticStatusDto>(diagnosticPath(id), { signal });

export const runDiagnostic = (id: string, body: DiagnosticRequestDto, signal: AbortSignal) =>
  request<DiagnosticResultDto>(diagnosticPath(id), { method: 'POST', body, signal });
