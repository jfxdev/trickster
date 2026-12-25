import { readdirSync } from 'node:fs';
import { open, readdir, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock } from '@trickster/sdk';
import { PluginManagementError } from '../../domain/managed-plugin.js';
import { errno } from './files.js';

/** A holder that has not renewed its lease for this long is considered dead. */
export const LEASE_MS = 15_000;
const RENEW_MS = 3000;
// Less than the lease, so that a holder that was suspended gives up before anyone takes over.
const TRUST_MS = 10_000;

export interface Lease {
  /**
   * Higher than that of every earlier holder. Whatever a holder creates carries this number, and it
   * deletes nothing with a higher one. So one that was suspended and goes on too late cannot harm
   * its successors, even in the middle of an operation that no check can stop.
   */
  readonly generation: number;
  /** Throws `LOCK_LOST` unless this process may still change the store. */
  assertHeld(): void;
  release(): Promise<void>;
}

export const MAX_GENERATION = 999_999_999_999_999;
const GENERATION = /^[1-9]\d{0,14}$/;
const generations = (names: readonly string[]): number[] =>
  names.filter((name) => GENERATION.test(name)).map(Number);
const latest = (names: readonly string[]): number => Math.max(0, ...generations(names));

const busy = (): PluginManagementError =>
  new PluginManagementError('STORE_BUSY', 'another process is changing the plugins; try again');

/**
 * Takes the exclusive right to change the store, or rejects with `STORE_BUSY` at once.
 *
 * Node.js offers no file locks, and process IDs mean nothing across containers. So the lock is a
 * file that its holder keeps touching. Each holder creates the file with the next number, which
 * only one process can, and the file with the highest number counts. A released lease is one whose
 * time is up: the file stays, because a number must never be used twice.
 *
 * `used` is the highest number in the committed state. It only matters if the state was restored
 * from a backup, which does not contain the lock.
 */
export async function acquireLease(directory: string, clock: Clock, used = 0): Promise<Lease> {
  const current = latest(await readdir(directory));
  if (current > 0) {
    const { mtimeMs } = await stat(join(directory, String(current))).catch((error: unknown) => {
      // Its successor has just removed it.
      if (errno(error) === 'ENOENT') throw busy();
      throw error;
    });
    // A time in the future means that the clock was set back. The lease must still end.
    if (Math.abs(clock.now() - mtimeMs) < LEASE_MS) throw busy();
  }

  const own = Math.max(current, used) + 1;
  const file = join(directory, String(own));
  let renewedAt = clock.now();
  const renew = async (at: number): Promise<void> => {
    await utimes(file, at / 1000, at / 1000);
    renewedAt = at;
  };
  try {
    await (await open(file, 'wx', 0o600)).close();
  } catch (error) {
    if (errno(error) === 'EEXIST') throw busy();
    throw error;
  }
  const abandon = async (error: unknown): Promise<never> => {
    await rm(file, { force: true }).catch(() => undefined);
    throw error;
  };
  await renew(renewedAt).catch((error: unknown) =>
    // Removed as outdated, so there is a later holder.
    abandon(errno(error) === 'ENOENT' ? busy() : error),
  );
  const names = await readdir(directory).catch(abandon);
  // Someone who read the same number may have come and gone, and have removed it since.
  if (latest(names) !== own) return abandon(busy());
  for (const older of generations(names).filter((generation) => generation < own)) {
    // Harmless if it stays; the next holder tries again.
    await rm(join(directory, String(older)), { force: true }).catch(() => undefined);
  }

  let renewal: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renew(clock.now()).catch(() => undefined);
  }, RENEW_MS).unref();

  return Object.freeze({
    generation: own,
    assertHeld() {
      const fresh = Math.abs(clock.now() - renewedAt) < TRUST_MS;
      if (!fresh || latest(readdirSync(directory)) !== own) {
        throw new PluginManagementError(
          'LOCK_LOST',
          'the change took too long, so another process may have taken over; nothing was changed',
        );
      }
    },
    async release() {
      clearInterval(timer);
      await renewal;
      // Left behind if this fails, and then expires.
      await utimes(file, 0, 0).catch(() => undefined);
    },
  });
}
