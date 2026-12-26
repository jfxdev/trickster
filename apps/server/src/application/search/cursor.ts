import type { Clock } from '@trickstarr/sdk';
import { AppError } from '../../domain/errors.js';
import type { TokenSealer } from '../ports.js';

/** Raised when the state below changes, so that cursors of an older server are refused. */
const FORMAT = 3;
/** Far above what a hundred providers with cursors of the greatest length need. */
export const MAX_CURSOR_LENGTH = 1024 * 1024;

/** Where one provider is to continue. */
export interface SourcePosition {
  readonly id: string;
  /** The provider's own cursor of the page to continue in. `null` is the first page. */
  readonly cursor: string | null;
  /** Releases of that page that have been used. */
  readonly offset: number;
  /** Releases of this provider that have been used on all pages. */
  readonly position: number;
  /** Failures in a row. */
  readonly failures: number;
  /** Fingerprints of the cursors followed so far. */
  readonly visited: readonly string[];
}

/** Everything needed to continue. The server itself remembers nothing. */
export interface Continuation {
  readonly sources: readonly SourcePosition[];
  /** Items returned so far. */
  readonly returned: number;
  /** Fingerprints of the releases returned so far, and of what they were verified to be. */
  readonly seen: readonly string[];
}

export interface CursorCodec {
  encode(binding: string, continuation: Continuation): string;
  /** Throws `INVALID_CURSOR`, `EXPIRED_CURSOR` or `CURSOR_MISMATCH`. */
  decode(binding: string, token: string): Continuation;
}

interface Sealed extends Continuation {
  readonly format: number;
  readonly binding: string;
  readonly expiresAt: number;
}

const invalid = () => new AppError('INVALID_CURSOR', 'The cursor is not valid');

export function createCursorCodec(options: {
  readonly sealer: TokenSealer;
  readonly clock: Clock;
  readonly ttlSeconds: number;
}): CursorCodec {
  const { sealer, clock, ttlSeconds } = options;

  function read(token: string): Sealed {
    const text = token.length > MAX_CURSOR_LENGTH ? undefined : sealer.open(token);
    if (text === undefined) throw invalid();
    // Only this service can have written it, but another version of it may have.
    const sealed = JSON.parse(text) as Partial<Sealed>;
    if (sealed.format !== FORMAT) throw invalid();
    return sealed as Sealed;
  }

  return {
    encode: (binding, { sources, returned, seen }) =>
      sealer.seal(
        JSON.stringify({
          format: FORMAT,
          binding: sealer.digest(binding),
          expiresAt: clock.now() + ttlSeconds * 1000,
          sources,
          returned,
          seen,
        } satisfies Sealed),
      ),
    decode: (binding, token) => {
      const sealed = read(token);
      if (clock.now() >= sealed.expiresAt) {
        throw new AppError('EXPIRED_CURSOR', 'The cursor has expired');
      }
      if (sealed.binding !== sealer.digest(binding)) {
        throw new AppError('CURSOR_MISMATCH', 'The cursor belongs to another search');
      }
      return sealed;
    },
  };
}
