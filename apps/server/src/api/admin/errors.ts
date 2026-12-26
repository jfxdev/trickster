import { PluginManagementError, type PluginManagementReason } from '../../domain/managed-plugin.js';
import {
  PluginAcquisitionError,
  type PluginAcquisitionReason,
} from '../../domain/plugin-acquisition.js';
import { REQUEST_ERROR_CODES, type Problem } from '../errors.js';

interface Answer {
  readonly status: number;
  /** When to try again if the failure itself does not say so. */
  readonly retryAfterMs?: number;
}

/**
 * Every reason why the application refuses to change plugins, and the status that says whose turn it is: 4xx the
 * operator's, 502 and 504 the source's, 503 and 507 this service's. As elsewhere, a source never causes 401, 403 or
 * 429. Exhaustive, so that a new reason cannot become an "internal error" unnoticed.
 */
const ANSWERS = {
  // The request.
  SELECTION_INVALID: { status: 400 },
  UNKNOWN_PLUGIN: { status: 404 },
  UNKNOWN_VERSION: { status: 404 },
  TOO_LARGE: { status: 413 },
  // It contradicts what is installed.
  PLUGINS_DECLARATIVE: { status: 409 },
  VERSION_CONFLICT: { status: 409 },
  VERSION_IN_USE: { status: 409 },
  ROLLBACK_UNAVAILABLE: { status: 409 },
  // The package is not the approved one, or cannot be used.
  NOT_APPROVED: { status: 422 },
  DIGEST_MISMATCH: { status: 422 },
  ARTIFACT_INVALID: { status: 422 },
  ARCHIVE_INVALID: { status: 422 },
  ARCHIVE_UNSAFE: { status: 422 },
  LAYOUT_INVALID: { status: 422 },
  BACKUP_INVALID: { status: 422 },
  PREFLIGHT_FAILED: { status: 422 },
  MANIFEST_INVALID: { status: 422 },
  SDK_INCOMPATIBLE: { status: 422 },
  INTEGRITY_MISSING: { status: 422 },
  // The source.
  SOURCE_INVALID: { status: 502 },
  SOURCE_REFUSED: { status: 502 },
  SOURCE_UNAVAILABLE: { status: 502 },
  DESTINATION_REFUSED: { status: 502 },
  TIMEOUT: { status: 504 },
  // This service.
  CANCELLED: { status: 499 },
  RATE_LIMITED: { status: 503, retryAfterMs: 60_000 },
  STORE_BUSY: { status: 503, retryAfterMs: 1000 },
  STORE_UNAVAILABLE: { status: 503 },
  STORE_UNSUPPORTED: { status: 503 },
  LOCK_LOST: { status: 503 },
  LOCKFILE_INVALID: { status: 503 },
  LOCKFILE_UNSUPPORTED: { status: 503 },
  LOCKFILE_MISSING: { status: 503 },
  DISK_FULL: { status: 507 },
  QUOTA_EXCEEDED: { status: 507 },
} as const satisfies Readonly<
  Record<PluginManagementReason | Exclude<PluginAcquisitionReason, 'BUSY' | 'NOT_FOUND'>, Answer>
>;

/** Reasons that would mean something else among the codes of the API. */
const RENAMED = {
  BUSY: { code: 'ACQUISITION_BUSY', status: 503, retryAfterMs: 5000 },
  NOT_FOUND: { code: 'PACKAGE_NOT_FOUND', status: 404 },
} as const;

export type AdminErrorCode =
  | keyof typeof ANSWERS
  | (typeof RENAMED)[keyof typeof RENAMED]['code']
  | 'PLUGINS_NOT_MANAGED'
  | 'PLUGIN_MAINTENANCE_UNAVAILABLE'
  | 'TLS_REQUIRED'
  | 'FORBIDDEN';

/** Every code that administration can answer with. */
export const ADMIN_ERROR_CODES: readonly string[] = [
  ...REQUEST_ERROR_CODES,
  'TLS_REQUIRED',
  'FORBIDDEN',
  'PLUGINS_NOT_MANAGED',
  'PLUGIN_MAINTENANCE_UNAVAILABLE',
  ...Object.values(RENAMED).map(({ code }) => code),
  ...Object.keys(ANSWERS),
];

export const DECLARATIVE: Problem = Object.freeze({
  status: 409,
  code: 'PLUGINS_DECLARATIVE',
  message: 'Edit the plugin declaration and restart the server',
});

export const NOT_MANAGED: Problem = Object.freeze({
  status: 409,
  code: 'PLUGINS_NOT_MANAGED',
  message: 'Plugins are listed in the configuration file. Set TRICKSTARR_PLUGIN_MODE to managed',
});

/** Whether plugin management refused the request. The texts of its errors are written to be shown. */
export function adminProblem(error: unknown): Problem | undefined {
  if (!(error instanceof PluginManagementError || error instanceof PluginAcquisitionError)) {
    return undefined;
  }
  const { reason, issues } = error;
  const answer: Answer & { readonly code: AdminErrorCode } =
    reason === 'BUSY' || reason === 'NOT_FOUND'
      ? RENAMED[reason]
      : { code: reason, ...ANSWERS[reason] };
  const [message = ''] = error.message.split(':');
  const given = error instanceof PluginAcquisitionError ? error.retryAfterMs : undefined;
  const retryAfterMs = given ?? answer.retryAfterMs;
  return {
    status: answer.status,
    code: answer.code,
    message,
    details: issues,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
