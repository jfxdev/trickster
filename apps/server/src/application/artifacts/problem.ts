export type ArtifactProblemCode =
  /** Malformed, ambiguous or beyond a limit. */
  | 'INVALID_ARTIFACT'
  /** Possibly correct, but of a kind this service cannot check. */
  | 'UNSUPPORTED_ARTIFACT';

/** Why an artifact was refused. The message names the rule, and never repeats a value. */
export class ArtifactProblem extends Error {
  override readonly name = 'ArtifactProblem';
  readonly code: ArtifactProblemCode;

  constructor(code: ArtifactProblemCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function invalid(message: string): never {
  throw new ArtifactProblem('INVALID_ARTIFACT', message);
}

export function unsupported(message: string): never {
  throw new ArtifactProblem('UNSUPPORTED_ARTIFACT', message);
}
