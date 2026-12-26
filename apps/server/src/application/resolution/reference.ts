import type { Category, Clock, Provenance, ReleaseCandidate, ReleaseRef } from '@trickstarr/sdk';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import type { TokenSealer } from '../ports.js';

/** Told apart by its content too, in case two kinds of token ever share a key. */
const PURPOSE = 'release-reference';
/** Raised when the content below changes, so that references of another server are refused. */
const FORMAT = 1;
/** The SDK's limit for the ID of a release. */
export const MAX_REFERENCE_LENGTH = 4096;

/** What a public release ID stands for. */
export interface ReleaseReference {
  readonly provider: ProviderIdentity;
  /** The provider's own reference. It may be sensitive: do not log it. */
  readonly ref: ReleaseRef;
  readonly category: Category;
  /** Declared by the source when the release was found. */
  readonly infoHash: string | null;
  /** Absent if it is unknown. */
  readonly infoHashOrigin?: Provenance;
}

interface Header {
  readonly purpose: string;
  readonly format: number;
  readonly expiresAt: number;
  readonly id: string;
  readonly version: string;
  readonly implementation?: string;
  readonly category: Category;
  readonly infoHash: string | null;
  /** Added later, so an older reference may lack it. */
  readonly infoHashOrigin?: Provenance;
}

export interface ReferenceCodec {
  /** Issues a public ID, which neither reveals the reference nor can be altered. */
  issue(
    provider: ProviderIdentity,
    release: Pick<ReleaseCandidate, 'ref' | 'category' | 'infoHash' | 'provenance'>,
  ): string;
  open(
    releaseId: string,
  ): ReleaseReference | 'INVALID_REFERENCE' | 'EXPIRED_REFERENCE' | 'VERSION_MISMATCH';
}

export interface ReferenceCodecOptions {
  /** Has keys of its own, so that a cursor is not even readable here. */
  readonly sealer: TokenSealer;
  readonly clock: Clock;
  readonly ttlSeconds: number;
  /** Pinned bytes of a known provider. Null for an unpinned provider, undefined if absent. */
  readonly implementationOf?: ((id: string) => string | null | undefined) | undefined;
}

export function createReferenceCodec(options: ReferenceCodecOptions): ReferenceCodec {
  const { sealer, clock, ttlSeconds, implementationOf } = options;
  return Object.freeze<ReferenceCodec>({
    issue: ({ id, version }, { ref, category, infoHash, provenance }) => {
      const origin = provenance['infoHash'];
      const implementation = implementationOf?.(id) ?? undefined;
      const header: Header = {
        purpose: PURPOSE,
        format: FORMAT,
        expiresAt: clock.now() + ttlSeconds * 1000,
        id,
        version,
        ...(implementation === undefined ? {} : { implementation }),
        category,
        infoHash,
        ...(origin === undefined ? {} : { infoHashOrigin: origin }),
      };
      // The reference is printable ASCII. As JSON it could take twice the space, which is limited.
      return sealer.seal(`${JSON.stringify(header)}\n${ref}`);
    },
    open: (releaseId) => {
      if (releaseId.length > MAX_REFERENCE_LENGTH) return 'INVALID_REFERENCE';
      const [, header, ref] = /^(\{.*\})\n(.+)$/.exec(sealer.open(releaseId) ?? '') ?? [];
      if (header === undefined || ref === undefined) return 'INVALID_REFERENCE';
      // Only this service can have written it, but another version of it may have.
      const { purpose, format, expiresAt, id, version, implementation, ...declared } = JSON.parse(
        header,
      ) as Header;
      if (purpose !== PURPOSE || format !== FORMAT) return 'INVALID_REFERENCE';
      if (clock.now() >= expiresAt) return 'EXPIRED_REFERENCE';
      const current = implementationOf?.(id);
      if (current !== undefined && current !== (implementation ?? null)) return 'VERSION_MISMATCH';
      const provider = Object.freeze({ id, version });
      return Object.freeze({ provider, ref: ref as ReleaseRef, ...declared });
    },
  });
}
