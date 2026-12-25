export type AppErrorCode =
  | 'CONFIG_INVALID'
  | 'SECRETS_INVALID'
  | 'PROVIDERS_INVALID'
  | 'PLUGINS_INVALID'
  | 'PLUGIN_MANAGEMENT_FAILED'
  | 'PLUGIN_ACQUISITION_FAILED'
  | 'ASSETS_INVALID'
  | 'UNKNOWN_PROVIDER'
  | 'PROVIDER_DISABLED'
  | 'INVALID_QUERY'
  /** Not issued by this service, altered, or sealed with a key that has since been rotated. */
  | 'INVALID_CURSOR'
  | 'EXPIRED_CURSOR'
  /** Issued for another query, or before a provider was changed. */
  | 'CURSOR_MISMATCH'
  | 'OVERLOADED'
  | 'UNAVAILABLE'
  | 'CANCELLED';

/** Application failure with a stable code. Messages never contain secret or configuration values. */
export class AppError extends Error {
  override readonly name = 'AppError';
  readonly code: AppErrorCode;
  readonly issues: readonly string[];

  constructor(code: AppErrorCode, message: string, issues: readonly string[] = []) {
    super(issues.length === 0 ? message : `${message}: ${issues.join('; ')}`);
    this.code = code;
    this.issues = issues;
  }
}
