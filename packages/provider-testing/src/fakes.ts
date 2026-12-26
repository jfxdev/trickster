import type { Clock, JsonValue, LogFields, Logger, ScopedCache } from '@trickstarr/sdk';

export const FAKE_EPOCH = 1_750_000_000_000;

export interface FakeClock extends Clock {
  advance(milliseconds: number): void;
}

export function createFakeClock(start: number = FAKE_EPOCH): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (milliseconds) => {
      current += milliseconds;
    },
  };
}

export interface LogEntry {
  readonly level: keyof Logger;
  readonly message: string;
  readonly fields: LogFields | undefined;
}

export interface FakeLogger extends Logger {
  readonly entries: readonly LogEntry[];
}

export function createFakeLogger(): FakeLogger {
  const entries: LogEntry[] = [];
  const record =
    (level: keyof Logger) =>
    (message: string, fields?: LogFields): void => {
      entries.push({ level, message, fields });
    };
  return {
    entries,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
}

/** In-memory cache that expires entries against the given clock. */
export function createFakeCache(clock: Clock): ScopedCache {
  const entries = new Map<string, { value: JsonValue; expiresAt: number }>();
  return {
    get: (key) => {
      const entry = entries.get(key);
      if (entry !== undefined && entry.expiresAt <= clock.now()) {
        entries.delete(key);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(entry?.value);
    },
    set: (key, value, ttlSeconds) => {
      entries.set(key, { value, expiresAt: clock.now() + ttlSeconds * 1000 });
      return Promise.resolve();
    },
    delete: (key) => {
      entries.delete(key);
      return Promise.resolve();
    },
  };
}
