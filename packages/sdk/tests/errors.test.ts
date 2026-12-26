import { describe, expect, it } from 'vitest';
import {
  assertActive,
  defineProvider,
  isProviderError,
  ProviderError,
  type Provider,
} from '@trickstarr/sdk';

describe('ProviderError', () => {
  it('carries a code, retry hint and cause', () => {
    const cause = new Error('socket');
    const error = new ProviderError('RATE_LIMITED', 'slow down', {
      retry: { retryAfterMs: 1000 },
      cause,
    });
    expect(isProviderError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retry: { retryAfterMs: 1000 }, cause });
  });

  it('recognizes an error from another copy of the SDK', () => {
    const foreign = Object.assign(new Error('x'), { name: 'ProviderError', code: 'TIMEOUT' });
    expect(isProviderError(foreign)).toBe(true);
  });

  it.each([
    null,
    new Error('plain'),
    { name: 'ProviderError', code: 'TIMEOUT' },
    Object.assign(new Error('x'), { name: 'ProviderError', code: 'MADE_UP' }),
    Object.assign(new Error('x'), { name: 'ProviderError', code: 'TIMEOUT', retry: 'soon' }),
  ])('rejects %j', (value) => {
    expect(isProviderError(value)).toBe(false);
  });
});

describe('assertActive', () => {
  const clock = { now: () => 100 };
  const call =
    (signal: AbortSignal, deadline = 200) =>
    () => {
      assertActive({ signal, clock, deadline });
    };

  it('passes while the call is live', () => {
    expect(call(new AbortController().signal)).not.toThrow();
  });

  it('distinguishes cancellation from a deadline', () => {
    expect(call(AbortSignal.abort())).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
    expect(call(AbortSignal.abort(new DOMException('late', 'TimeoutError')))).toThrow(
      expect.objectContaining({ code: 'TIMEOUT' }),
    );
    expect(call(new AbortController().signal, 100)).toThrow(
      expect.objectContaining({ code: 'TIMEOUT' }),
    );
  });
});

describe('defineProvider', () => {
  it('freezes the definition', () => {
    expect(Object.isFrozen(defineProvider({} as Provider))).toBe(true);
  });
});
