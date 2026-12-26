import { ProviderError } from '@trickstarr/sdk';

/** A request our own policy refuses. It says nothing about the health of the source. */
export class PolicyViolation extends ProviderError {
  constructor(message: string) {
    super('ACCESS_DENIED', message);
  }
}
