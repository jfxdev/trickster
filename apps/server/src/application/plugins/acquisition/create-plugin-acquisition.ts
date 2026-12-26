import type { Clock, Logger } from '@trickstarr/sdk';
import { PluginManagementError } from '../../../domain/managed-plugin.js';
import {
  isRemoteSelection,
  parseArchiveDigest,
  PluginAcquisitionError,
  type ArchiveDigest,
  type ArtifactSelection,
} from '../../../domain/plugin-acquisition.js';
import type { ContentHasher } from '../../ports.js';
import type { InspectedPackage } from '../inspect-package.js';
import type { PluginManagementStatus, PluginManager } from '../plugin-manager.js';
import type { PluginPackage } from '../plugin-store.js';
import { sameContent } from '../state.js';
import { ACQUISITION_TIMEOUT_MS, MAX_CONCURRENT_ACQUISITIONS } from './limits.js';
import type {
  PluginAcquisition,
  AcquisitionReport,
  InstallationState,
} from './plugin-acquisition.js';
import type {
  AcquiredArchive,
  AcquisitionCall,
  ArchiveDigests,
  ArchiveReader,
  ArtifactSources,
} from './ports.js';

export interface ArtifactAcquisitionOptions {
  readonly sources: ArtifactSources;
  readonly archives: ArchiveReader;
  readonly inspect: PluginManager['inspect'];
  readonly hasher: ContentHasher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeoutMs?: number;
}

export interface Acquired {
  readonly report: AcquisitionReport;
  readonly files: PluginPackage;
}

function assertSelection(selection: ArtifactSelection): void {
  // Adapters pass on what they were sent, so the type alone is no proof.
  const { type, content } = { ...selection } as { type?: unknown; content?: unknown };
  const isContent =
    content instanceof Uint8Array ||
    (typeof content === 'object' && content !== null && Symbol.asyncIterator in content);
  if (type === 'local' ? !isContent : !isRemoteSelection(selection)) {
    throw new PluginAcquisitionError('SELECTION_INVALID', 'this does not name one exact package');
  }
}

/** Compares with every digest that is known. One that differs is never outvoted by another. */
function assertIntegrity(
  digests: ArchiveDigests,
  published: ArchiveDigest | undefined,
  expected: ArchiveDigest | undefined,
): void {
  const differs = (digest: ArchiveDigest | undefined) =>
    digest !== undefined && digests[digest.algorithm] !== digest.hex;
  if (differs(published)) {
    throw new PluginAcquisitionError(
      'DIGEST_MISMATCH',
      'the archive is not the one that the source describes',
    );
  }
  if (differs(expected)) {
    throw new PluginAcquisitionError('DIGEST_MISMATCH', 'the archive is not the expected one');
  }
}

function installationOf(
  { plugins }: PluginManagementStatus,
  plugin: InspectedPackage,
): InstallationState {
  const { id, version } = plugin.manifest;
  const known = plugins.find((entry) => entry.id === id);
  if (known === undefined) return 'new';
  const installed = known.versions.find((entry) => entry.version === version);
  if (installed === undefined) return 'new-version';
  return sameContent(installed, plugin) ? 'installed' : 'conflict';
}

export function createArtifactAcquisition(options: ArtifactAcquisitionOptions) {
  const { sources, archives, inspect, hasher, clock, logger } = options;
  const { timeoutMs = ACQUISITION_TIMEOUT_MS } = options;
  const shutdown = new AbortController();
  const running = new Set<Promise<unknown>>();

  const fetchArchive = (
    selection: ArtifactSelection,
    call: AcquisitionCall,
  ): Promise<AcquiredArchive> => {
    switch (selection.type) {
      case 'npm':
        return sources.npm.acquire(selection, call);
      case 'github':
        return sources.github.acquire(selection, call);
      case 'local':
        return sources.local.acquire(selection, call);
    }
  };

  /** Everything up to the point where the plugin manager takes over. */
  async function acquire(
    selection: ArtifactSelection,
    expected: ArchiveDigest | undefined,
    call: AcquisitionCall,
  ): Promise<Acquired> {
    const archive = await fetchArchive(selection, call);
    const { bytes, published } = archive;
    const digests = { sha256: hasher.sha256(bytes), sha512: hasher.sha512(bytes) };
    // Before anything looks inside.
    assertIntegrity(digests, published, expected);
    const { files, entries, unpackedBytes } = await archives.read(bytes, call.signal);
    const report = Object.freeze<AcquisitionReport>({
      source: archive.provenance(digests),
      archive: { bytes: bytes.byteLength, unpackedBytes, entries },
      integrity: {
        sha256: digests.sha256,
        sha512: `sha512-${Buffer.from(digests.sha512, 'hex').toString('base64')}`,
        published: published === undefined ? 'absent' : 'verified',
        expected: expected === undefined ? 'absent' : 'verified',
      },
      plugin: inspect(files),
    });
    return { report, files };
  }

  /** The reason why a call was ended. Whatever failed because of it is only a consequence. */
  const endOf = (caller: AbortSignal | undefined): PluginAcquisitionError => {
    if (shutdown.signal.aborted) {
      return new PluginAcquisitionError('CANCELLED', 'the service is shutting down');
    }
    return caller?.aborted === true
      ? new PluginAcquisitionError('CANCELLED', 'the acquisition was cancelled')
      : new PluginAcquisitionError('TIMEOUT', 'the acquisition took too long');
  };

  const assertWanted = (caller: AbortSignal | undefined): void => {
    if (shutdown.signal.aborted || caller?.aborted === true) throw endOf(caller);
  };

  /** Bounds a call in number and time. The bound ends where `finish` begins. */
  async function bounded<T>(
    selection: ArtifactSelection,
    expected: ArchiveDigest | undefined,
    caller: AbortSignal | undefined,
    finish: (acquired: Acquired) => Promise<T>,
  ): Promise<T> {
    assertWanted(caller);
    if (running.size >= MAX_CONCURRENT_ACQUISITIONS) {
      throw new PluginAcquisitionError('BUSY', 'other packages are being acquired');
    }
    const expiry = new AbortController();
    const timer = setTimeout(() => {
      expiry.abort();
    }, timeoutMs);
    const signal = AbortSignal.any([
      shutdown.signal,
      expiry.signal,
      ...(caller === undefined ? [] : [caller]),
    ]);
    const work = (async () => {
      let acquired: Acquired;
      try {
        acquired = await acquire(selection, expected, {
          signal,
          deadline: clock.now() + timeoutMs,
        });
        signal.throwIfAborted();
      } catch (error) {
        throw signal.aborted ? endOf(caller) : error;
      } finally {
        clearTimeout(timer);
      }
      return finish(acquired);
    })();
    running.add(work);
    try {
      return await work;
    } catch (error) {
      if (error instanceof PluginAcquisitionError || error instanceof PluginManagementError) {
        logger.warn('plugin acquisition failed', { source: selection.type, reason: error.reason });
      }
      throw error;
    } finally {
      running.delete(work);
    }
  }

  return Object.freeze({
    assertWanted,
    get: bounded,
    async close() {
      shutdown.abort();
      await Promise.allSettled(running);
      await sources.close();
    },
  });
}

export interface PluginAcquisitionOptions extends Omit<ArtifactAcquisitionOptions, 'inspect'> {
  readonly manager: PluginManager;
}

export function createPluginAcquisition(options: PluginAcquisitionOptions): PluginAcquisition {
  const { manager } = options;
  const artifacts = createArtifactAcquisition({
    ...options,
    inspect: (files) => manager.inspect(files),
  });

  return Object.freeze<PluginAcquisition>({
    // Asynchronous, so that a refusal is always a rejection.
    async preview(selection, { expected: text, signal } = {}) {
      assertSelection(selection);
      const expected = parseArchiveDigest(text);
      if (text !== undefined && expected === undefined) {
        throw new PluginAcquisitionError('SELECTION_INVALID', 'the expected digest is not one');
      }
      return artifacts.get(selection, expected, signal, async ({ report }) => {
        const installation = installationOf(await manager.status(), report.plugin);
        artifacts.assertWanted(signal);
        return Object.freeze({ ...report, installation });
      });
    },

    async install(selection, approval, { signal } = {}) {
      assertSelection(selection);
      const given = approval as Partial<Record<keyof typeof approval, unknown>> | undefined;
      const approved = parseArchiveDigest(given?.archive);
      if (given?.trusted !== true || approved === undefined) {
        throw new PluginAcquisitionError(
          'NOT_APPROVED',
          'the operator has not approved an archive by its digest',
        );
      }
      return artifacts.get(selection, approved, signal, async ({ report, files }) => {
        const { expected } = approval;
        const status = await manager.install({
          files,
          source: report.source,
          approval: { trusted: true, ...(expected === undefined ? {} : { expected }) },
        });
        return Object.freeze({ ...report, status });
      });
    },

    close: artifacts.close,
  });
}
