import type { SessionStateDto } from './dto.js';
import type { Session } from './sessions.js';

// As in version 1, every field is named here, so nothing new can leave the application by accident.

export const toSessionState = (session: Session | undefined): SessionStateDto =>
  session === undefined
    ? { authenticated: false, csrfToken: null, expiresAt: null }
    : {
        authenticated: true,
        csrfToken: session.csrfToken,
        expiresAt: new Date(session.expiresAt).toISOString(),
      };
