export type AppErrorCode =
  | 'CONFIG_INVALID'
  | 'SECRETS_INVALID'
  | 'PROVIDERS_INVALID'
  | 'PLUGINS_INVALID'
  | 'ASSETS_INVALID'
  | 'UNKNOWN_PROVIDER'
  | 'PROVIDER_DISABLED';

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
