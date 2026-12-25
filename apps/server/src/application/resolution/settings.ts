export interface ResolutionSettings {
  /** How long the ID of a release can be resolved. */
  readonly referenceTtlSeconds: number;
}

/** Long enough to come back to a result on the same day. */
export const DEFAULT_RESOLUTION: ResolutionSettings = Object.freeze({
  referenceTtlSeconds: 86_400,
});

/** The most an operator may configure. */
export const RESOLUTION_CEILINGS: ResolutionSettings = Object.freeze({
  referenceTtlSeconds: 604_800,
});
