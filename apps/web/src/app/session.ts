import type { LoginRequestDto, SessionStateDto } from '@trickstarr/server/contract';
import { readonly, ref } from 'vue';
import { adoptSession, ApiError, request, whenSessionEnds } from '../api/client.js';

type SessionStatus = 'unknown' | 'signed-in' | 'signed-out';

const status = ref<SessionStatus>('unknown');
const listeners: (() => void)[] = [];

export const sessionStatus = readonly(status);

/** Runs `forget` whenever a session is over, so that nothing of it stays on the screen or in memory. */
export function onSignedOut(forget: () => void): void {
  listeners.push(forget);
}

function adopt(state: SessionStateDto): void {
  adoptSession(state);
  status.value = state.authenticated ? 'signed-in' : 'signed-out';
}

function end(): void {
  const wasSignedIn = status.value === 'signed-in';
  adopt({ authenticated: false, csrfToken: null, expiresAt: null });
  if (wasSignedIn) for (const forget of listeners) forget();
}
whenSessionEnds(end);

/** Asks the server whether the cookie of an earlier visit is still good. */
export async function loadSession(): Promise<void> {
  adopt(await request<SessionStateDto>('session'));
}

export async function signIn(password: string): Promise<void> {
  const body: LoginRequestDto = { password };
  adopt(await request<SessionStateDto>('session', { method: 'POST', body }));
}

export async function signOut(): Promise<void> {
  try {
    await request('session', { method: 'DELETE' });
  } catch (error) {
    // It was over already. Anything else is told, because then the session still exists.
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
  }
  end();
}
