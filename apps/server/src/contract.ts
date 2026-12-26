/** Types of what the web UI sends and receives. Nothing here exists at run time. */
export type {
  LimitationDto,
  PluginDto,
  PluginInstallationDto,
  PluginInstallationRequestDto,
  PluginPreflightDto,
  PluginPreviewDto,
  PluginPreviewRequestDto,
  PluginRollbackRequestDto,
  PluginsResponseDto,
  PluginUpdateRequestDto,
  UploadInstallationQueryDto,
  UploadPreviewQueryDto,
} from './api/admin/dto.js';
export type {
  DiagnosticRequestDto,
  DiagnosticResultDto,
  DiagnosticStatusDto,
} from './api/diagnostics/dto.js';
export type { LoginRequestDto, ServiceStatusDto, SessionStateDto } from './api/ui/dto.js';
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
