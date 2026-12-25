import type { Logger } from '@trickster/sdk';
import { Valkey } from 'iovalkey';
import type { CacheStore } from '../../application/cache/cache-store.js';

const KEY_PREFIX = 'trickster:';
const MAX_VALUE_LENGTH = 8 * 1024 * 1024;
const SOCKET_TIMEOUT_MS = 2000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface ValkeyStoreOptions {
  /** May contain a password. Never logged. */
  readonly url: string;
  readonly logger: Logger;
  /** The most one command may hold up a search. */
  readonly timeoutMs?: number;
  /** Called for every command that failed or was not tried because there is no connection. */
  readonly onUnavailable?: () => void;
}

export interface ValkeyStore extends CacheStore {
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
export function createValkeyStore(options: ValkeyStoreOptions): ValkeyStore {
  const { url, logger, timeoutMs = 250, onUnavailable = () => undefined } = options;
  let healthy: boolean | undefined;
  let closed = false;
  const client = new Valkey(url, {
    // IPv4 and IPv6 alike. The fallback would settle for one of them after an outage.
    family: 0,
    familyFallback: { enabled: false },
    commandTimeout: timeoutMs,
    // Without this, commands sent to a server that has stopped answering would pile up.
    socketTimeout: SOCKET_TIMEOUT_MS,
    connectTimeout: 5000,
    retryStrategy: (retries) => Math.min(MAX_RECONNECT_DELAY_MS, 100 * 2 ** retries),
    // A cache has nothing to catch up on after an outage.
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  });

  // One line per change, not one per attempt.
  const lost = (reason: string) => {
    if (healthy !== false && !closed) {
      logger.warn('valkey is unavailable; only the local cache is used', { reason });
    }
    healthy = false;
  };
  client.on('error', (error: unknown) => {
    lost(reasonOf(error));
  });
  // A server that ends the connection in good order causes no error.
  client.on('close', () => {
    lost('closed');
  });
  client.on('ready', () => {
    healthy = true;
    logger.info('valkey cache connected');
  });

  async function attempt<T>(command: () => Promise<T>): Promise<T | undefined> {
    if (client.status === 'ready') {
      try {
        return await command();
      } catch (error) {
        logger.debug('valkey command failed', { reason: reasonOf(error) });
      }
    }
    onUnavailable();
    return undefined;
  }

  return Object.freeze({
    get: async (key: string) => {
      const value = await attempt(() => client.get(KEY_PREFIX + key));
      return value === null || (value?.length ?? 0) > MAX_VALUE_LENGTH ? undefined : value;
    },
    set: async (key: string, value: string, ttlMs: number) => {
      const milliseconds = Math.floor(ttlMs);
      if (milliseconds < 1 || value.length > MAX_VALUE_LENGTH) return;
      await attempt(() => client.set(KEY_PREFIX + key, value, 'PX', milliseconds));
    },
    close: () => {
      closed = true;
      client.disconnect();
    },
  });
}
