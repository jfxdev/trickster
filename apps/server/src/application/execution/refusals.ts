import type { ExecutionErrorCode } from './provider-executor.js';

/**
 * With these a source refuses its content, as opposed to being out of reach. What it said before is
 * withdrawn.
 */
export const REFUSALS: ReadonlySet<ExecutionErrorCode> = new Set([
  'ACCESS_DENIED',
  'CHALLENGE_REQUIRED',
]);
