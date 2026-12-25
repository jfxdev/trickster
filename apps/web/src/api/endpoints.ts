import type {
  PluginsResponseDto,
  ProvidersResponseDto,
  ResolutionDto,
  SearchRequestDto,
  SearchResponseDto,
  ServiceStatusDto,
} from '@trickster/server/contract';
import { request } from './client.js';

export type Provider = ProvidersResponseDto['providers'][number];
export type Plugin = PluginsResponseDto['plugins'][number];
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
