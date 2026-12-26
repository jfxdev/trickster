import type { ReleaseRef } from '@trickstarr/sdk';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import type { TokenSealer } from '../ports.js';

const PURPOSE = 'release-guid';
/** Never raise this without need: every client would take every release for a new one. */
const FORMAT = 1;

/**
 * Names a release for clients that want to recognize it: the same in every response, 43 characters
 * long and opaque. It cannot be resolved, reveals nothing about the reference, and says nothing about
 * content: two equal releases of different sources have different ones. See ADR 017.
 */
export type ReleaseGuid = (provider: Pick<ProviderIdentity, 'id'>, ref: ReleaseRef) => string;

/** `digest` has a key of its own, so that a GUID matches no other fingerprint of the server. */
export function createReleaseGuid({ digest }: Pick<TokenSealer, 'digest'>): ReleaseGuid {
  // Without the version, so that updating a provider does not make all of its releases look new.
  return ({ id }, ref) => digest(JSON.stringify([PURPOSE, FORMAT, id, ref]));
}
