/** What the service accepts from its clients, all of them together. */
export interface ApiSettings {
  /** Authenticated API requests in progress at once. More are refused. */
  readonly maxConcurrentRequests: number;
  readonly requestsPerMinute: number;
}

/** Far above what one person's tools need, and low enough to stop one that has run wild. */
export const DEFAULT_API: ApiSettings = Object.freeze({
  maxConcurrentRequests: 32,
  requestsPerMinute: 300,
});

/** The most an operator may configure. */
export const API_CEILINGS: ApiSettings = Object.freeze({
  maxConcurrentRequests: 256,
  requestsPerMinute: 6000,
});
