import type { Logger } from '@trickstarr/sdk';
import { createClient } from '@redis/client';
import type { SharedStore } from '../../application/cache/cache-store.js';

const KEY_PREFIX = 'trickstarr:';
const MAX_VALUE_LENGTH = 8 * 1024 * 1024;
const MAX_PENDING_COMMANDS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface RedisStoreOptions {
  /** May contain a password. Never logged. */
  readonly url: string;
  readonly logger: Logger;
  /** The most one command may hold up a search. */
  readonly timeoutMs?: number;
  /** Called for every command that failed or was not tried because there is no connection. */
  readonly onUnavailable?: () => void;
}

export interface RedisStore extends SharedStore {
  readonly close: () => void;
}

function reasonOf(error: unknown): string {
  // Messages may name the host, and quote what the server answered. Only the code that starts an
  // answer, such as `WRONGPASS`, is safe.
  if (!(error instanceof Error)) return 'unknown';
  if ('code' in error && typeof error.code === 'string') return error.code;
  return /^[A-Z]{3,20}(?= )/.exec(error.message)?.[0] ?? error.name;
}

/**
 * Connects in the background and keeps trying. While there is no connection, every read is a miss
 * and every write is skipped at once, so an outage costs a search next to nothing.
 */
export function createRedisStore(options: RedisStoreOptions): RedisStore {
  const { url, logger, timeoutMs = 250, onUnavailable = () => undefined } = options;
  let healthy: boolean | undefined;
  let sessions = 0;
  const client = createClient({
    url,
    disableOfflineQueue: true,
    commandsQueueMaxLength: MAX_PENDING_COMMANDS,
    maintNotifications: 'disabled',
    disableClientInfo: true,
    // By default the timeout ends once a command has been sent, however long the answer takes.
    commandOptions: { timeout: timeoutMs, rejectInFlight: true },
    socket: {
      connectTimeout: 5000,
      reconnectStrategy: (retries) => Math.min(MAX_RECONNECT_DELAY_MS, 100 * 2 ** retries),
    },
  });

  // One line per change, not one per attempt.
  client.on('error', (error: unknown) => {
    if (healthy !== false) {
      logger.warn('redis is unavailable; only the local cache is used', {
        reason: reasonOf(error),
      });
    }
    healthy = false;
  });
  // Emitted in the same step in which the client becomes ready, so no command can slip in before.
  client.on('ready', () => {
    sessions += 1;
    healthy = true;
    logger.info('redis cache connected');
  });
  // Failures are reported by the event above. This settles only on success or on `close`.
  client.connect().catch(() => undefined);

  async function attempt<T>(command: () => Promise<T>): Promise<T | undefined> {
    if (client.isReady) {
      try {
        return await command();
      } catch (error) {
        logger.debug('redis command failed', { reason: reasonOf(error) });
      }
    }
    onUnavailable();
    return undefined;
  }

  return Object.freeze({
    session: () => sessions,
    get: async (key: string) => {
      const value = await attempt(() => client.get(KEY_PREFIX + key));
      return value === null || (value?.length ?? 0) > MAX_VALUE_LENGTH ? undefined : value;
    },
    set: async (key: string, value: string, ttlMs: number) => {
      const milliseconds = Math.floor(ttlMs);
      if (milliseconds < 1 || value.length > MAX_VALUE_LENGTH) return;
      await attempt(() =>
        client.set(KEY_PREFIX + key, value, { expiration: { type: 'PX', value: milliseconds } }),
      );
    },
    // The number of keys removed, which does not matter, or nothing if the command failed.
    delete: async (key: string) =>
      (await attempt(() => client.del(KEY_PREFIX + key))) !== undefined,
    close: () => {
      if (client.isOpen) client.destroy();
    },
  });
}
