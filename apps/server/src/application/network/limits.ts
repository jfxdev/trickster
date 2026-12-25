/** Network limits the server owns. A provider can only make them stricter. */
export interface NetworkLimits {
  readonly httpConcurrency: number;
  /** Disposable browser contexts in the single browser. */
  readonly browserContexts: number;
  readonly queueSize: number;
  readonly sourceConcurrency: number;
  /** Per source and per host. */
  readonly requestsPerSecond: number;
  readonly burst: number;
  readonly globalRequestsPerSecond: number;
  readonly globalBurst: number;
  readonly deadlineMs: number;
  /** An HTTP body, encoded and decoded, or a rendered page. */
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
  readonly maxRetries: number;
  readonly renderMaxRequests: number;
  readonly renderMaxBytes: number;
}

const MIB = 1024 * 1024;

/** Benchmark hypotheses, not guarantees. */
export const DEFAULT_LIMITS: NetworkLimits = Object.freeze({
  httpConcurrency: 8,
  browserContexts: 2,
  queueSize: 100,
  sourceConcurrency: 1,
  requestsPerSecond: 1,
  burst: 2,
  globalRequestsPerSecond: 8,
  globalBurst: 16,
  deadlineMs: 30_000,
  maxResponseBytes: 5 * MIB,
  maxRedirects: 5,
  maxRetries: 2,
  renderMaxRequests: 100,
  renderMaxBytes: 20 * MIB,
});

/** The most an operator may configure. */
export const LIMIT_CEILINGS: NetworkLimits = Object.freeze({
  httpConcurrency: 32,
  browserContexts: 4,
  queueSize: 1000,
  sourceConcurrency: 4,
  requestsPerSecond: 10,
  burst: 20,
  globalRequestsPerSecond: 50,
  globalBurst: 100,
  deadlineMs: 60_000,
  maxResponseBytes: 5 * MIB,
  maxRedirects: 10,
  maxRetries: 3,
  renderMaxRequests: 500,
  renderMaxBytes: 50 * MIB,
});

/** Limits for which zero is meaningful. */
export const MAY_BE_ZERO: ReadonlySet<keyof NetworkLimits> = new Set([
  'queueSize',
  'maxRedirects',
  'maxRetries',
]);
