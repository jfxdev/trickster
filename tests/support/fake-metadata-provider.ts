import type { ArtifactMetadata, Provenance } from '@trickstarr/sdk';
import type { MetadataLookup, MetadataProvider, MetadataSubject } from '@trickstarr/server';

export interface FakeWork {
  readonly metadata?: Partial<ArtifactMetadata>;
  readonly provenance?: Readonly<Record<string, Provenance>>;
}

export interface FakeMetadataProvider extends MetadataProvider {
  /** What was asked, in order. */
  readonly subjects: readonly MetadataSubject[];
}

/**
 * Knows the given works by name and nothing else, without a network. A function instead of a work
 * may answer anything, now or later, or throw.
 */
export function createFakeMetadataProvider(
  works: Readonly<Record<string, FakeWork | ((signal: AbortSignal) => unknown)>>,
): FakeMetadataProvider {
  const subjects: MetadataSubject[] = [];
  return {
    id: 'fake-metadata',
    version: '1.0.0',
    subjects,
    lookup: async (subject, { signal }) => {
      subjects.push(subject);
      const { name } = subject;
      const work = Object.hasOwn(works, name) ? works[name] : undefined;
      if (typeof work === 'function') return (await work(signal)) as MetadataLookup;
      if (work === undefined) return { ok: true, value: null };
      const unknown = { description: null, bio: null, releaseDate: null, attributes: {} };
      return {
        ok: true,
        value: {
          metadata: { name, ...unknown, ...work.metadata },
          provenance: work.provenance ?? {},
        },
      };
    },
  };
}
