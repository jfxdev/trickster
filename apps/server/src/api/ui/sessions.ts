import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '@trickstarr/sdk';

export interface SessionLimits {
  /** Ends a session that nobody uses. */
  readonly idleMs: number;
  /** Ends every session, used or not. */
  readonly lifetimeMs: number;
  /** Bounds memory. The one that was unused for longest makes room. */
  readonly maxSessions: number;
}

export const DEFAULT_SESSIONS: SessionLimits = Object.freeze({
  idleMs: 2 * 60 * 60_000,
  lifetimeMs: 12 * 60 * 60_000,
  maxSessions: 16,
});

export interface Session {
  /** Proves that a request comes from the page that signed in, and not from another site. */
  readonly csrfToken: string;
  /** The latest it can end, in milliseconds since the epoch. */
  readonly expiresAt: number;
}

/**
 * Operator sessions of the web UI. In memory only: they end with the process, so a changed password
 * takes effect everywhere at once.
 */
export interface SessionStore {
  /** Returns the token once. The store itself keeps only its fingerprint. */
  open(): { readonly token: string; readonly session: Session };
  /** Finds a session that is still valid, and counts as using it. */
  find(token: string | undefined): Session | undefined;
  close(token: string | undefined): void;
}

const secret = (): string => randomBytes(32).toString('base64url');
const fingerprint = (text: string): Buffer => createHash('sha256').update(text).digest();

/** Compares in constant time. */
export const sameSecret = (expected: string, candidate: unknown): boolean =>
  typeof candidate === 'string' && timingSafeEqual(fingerprint(expected), fingerprint(candidate));

export function createSessionStore(
  clock: Clock,
  limits: SessionLimits = DEFAULT_SESSIONS,
): SessionStore {
  // Ordered by last use, the oldest first.
  const sessions = new Map<string, { readonly session: Session; usedAt: number }>();
  // Looking up a fingerprint tells nothing about the token through the time it takes.
  const keyOf = (token: string) => fingerprint(token).toString('hex');

  return Object.freeze<SessionStore>({
    open: () => {
      if (sessions.size >= limits.maxSessions) {
        const [oldest] = sessions.keys();
        if (oldest !== undefined) sessions.delete(oldest);
      }
      const now = clock.now();
      const token = secret();
      const session = Object.freeze({
        csrfToken: secret(),
        expiresAt: now + limits.lifetimeMs,
      });
      sessions.set(keyOf(token), { session, usedAt: now });
      return { token, session };
    },
    find: (token) => {
      if (token === undefined) return undefined;
      const key = keyOf(token);
      const entry = sessions.get(key);
      if (entry === undefined) return undefined;
      sessions.delete(key);
      const now = clock.now();
      if (now >= entry.session.expiresAt || now >= entry.usedAt + limits.idleMs) return undefined;
      sessions.set(key, { ...entry, usedAt: now });
      return entry.session;
    },
    close: (token) => {
      if (token !== undefined) sessions.delete(keyOf(token));
    },
  });
}
