import { createFakeClock } from '@trickstarr/provider-testing';
import { describe, expect, it } from 'vitest';
import { createSessionStore, sameSecret } from '../../src/api/ui/sessions.js';

const LIMITS = { idleMs: 100, lifetimeMs: 250, maxSessions: 2 };

function setup() {
  const clock = createFakeClock();
  return { clock, sessions: createSessionStore(clock, LIMITS) };
}

describe('session store', () => {
  it('finds a session by its token only', () => {
    const { sessions } = setup();
    const { token, session } = sessions.open();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(session.csrfToken).toMatch(/^[\w-]{43}$/);
    expect(session.csrfToken).not.toBe(token);
    expect(sessions.find(token)).toBe(session);
    expect(sessions.find(session.csrfToken)).toBeUndefined();
    expect(sessions.find('')).toBeUndefined();
    expect(sessions.find(undefined)).toBeUndefined();
  });

  it('gives every session tokens of its own', () => {
    const { sessions } = setup();
    const [a, b] = [sessions.open(), sessions.open()];
    expect(new Set([a.token, b.token, a.session.csrfToken, b.session.csrfToken]).size).toBe(4);
  });

  it('ends a session that is not used, and keeps one that is', () => {
    const { clock, sessions } = setup();
    const used = sessions.open();
    const idle = sessions.open();
    clock.advance(99);
    expect(sessions.find(used.token)).toBeDefined();
    clock.advance(1);
    expect(sessions.find(idle.token)).toBeUndefined();
    clock.advance(98);
    expect(sessions.find(used.token)).toBeDefined();
  });

  it('ends every session after its lifetime', () => {
    const { clock, sessions } = setup();
    const { token } = sessions.open();
    for (let step = 0; step < 4; step += 1) {
      clock.advance(60);
      expect(sessions.find(token)).toBeDefined();
    }
    clock.advance(10);
    expect(sessions.find(token)).toBeUndefined();
  });

  it('makes room by ending the one that was unused for longest', () => {
    const { sessions } = setup();
    const first = sessions.open();
    const second = sessions.open();
    sessions.find(first.token);
    const third = sessions.open();
    expect(sessions.find(first.token)).toBeDefined();
    expect(sessions.find(second.token)).toBeUndefined();
    expect(sessions.find(third.token)).toBeDefined();
  });

  it('closes a session at once, and ignores unknown ones', () => {
    const { sessions } = setup();
    const { token } = sessions.open();
    sessions.close('something else');
    sessions.close(undefined);
    expect(sessions.find(token)).toBeDefined();
    sessions.close(token);
    expect(sessions.find(token)).toBeUndefined();
  });

  it('compares secrets of any type', () => {
    expect(sameSecret('abc', 'abc')).toBe(true);
    for (const wrong of ['ab', 'abcd', '', undefined, ['abc']]) {
      expect(sameSecret('abc', wrong)).toBe(false);
    }
  });
});
