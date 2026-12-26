import { AppError } from './errors.js';

/** One plugin the operator trusts: where it is, and exactly which bytes it must consist of. */
export interface PluginPin {
  /** Provider ID the plugin's manifest must declare. */
  readonly id: string;
  /** Exact manifest version when supplied by the persistent store. */
  readonly version?: string;
  /** Directory of the plugin, relative to the plugin directory. Defaults to the ID. */
  readonly path?: string | undefined;
  /** Lowercase hexadecimal SHA-256 digests. */
  readonly manifestSha256: string;
  readonly artifactSha256: string;
}

export interface PluginSource {
  /** Absolute path of the plugin directory. It is only ever read. */
  readonly directory: string | undefined;
  /** Nothing outside this list is looked at. */
  readonly allow: readonly PluginPin[];
}

export type PluginProblemCode =
  | 'DIRECTORY_INVALID'
  | 'DUPLICATE_ID'
  | 'UNSAFE_PATH'
  | 'NOT_FOUND'
  | 'UNREADABLE'
  | 'TOO_LARGE'
  | 'DIGEST_MISMATCH'
  | 'MANIFEST_MALFORMED'
  | 'ID_MISMATCH'
  | 'VERSION_MISMATCH';

export interface PluginProblem {
  readonly code: PluginProblemCode;
  /** Absent when the problem is the plugin directory itself. */
  readonly pluginId?: string;
  /** Never contains an absolute path or plugin content. */
  readonly message: string;
}

/** Raised before any plugin code runs. Lists the first problem of each plugin, in
 * allowlist order. */
export class PluginError extends AppError {
  readonly problems: readonly PluginProblem[];

  constructor(problems: readonly PluginProblem[]) {
    super(
      'PLUGINS_INVALID',
      'Plugin verification failed',
      problems.map(
        ({ code, pluginId, message }) => `${pluginId ?? 'plugins'}: ${message} (${code})`,
      ),
    );
    this.problems = problems;
  }
}
