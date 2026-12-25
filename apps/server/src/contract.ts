/** Types of what the web UI sends and receives. Nothing here exists at run time. */
export type {
  LoginRequestDto,
  PluginsResponseDto,
  ServiceStatusDto,
  SessionStateDto,
} from './api/ui/dto.js';
export type { ApiErrorBody } from './api/errors.js';
export type {
  AlternativeDto,
  IdentityDto,
  ProvidersResponseDto,
  ReleaseDto,
  ResolutionDto,
  SearchRequestDto,
  SearchResponseDto,
} from './api/v1/dto.js';
