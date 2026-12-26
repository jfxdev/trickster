import {
  ATTRIBUTE_LIMITS,
  attributesSchema,
  type ArtifactMetadata,
  type JsonObject,
  type Provenance,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import type { KnownRelease } from '../../src/application/resolution/known-releases.js';
import { mergeMetadata } from '../../src/application/resolution/metadata.js';

const described = (
  metadata: Partial<ArtifactMetadata>,
  provenance: Record<string, Provenance> = {},
): KnownRelease => ({
  metadata: {
    name: 'Paper',
    description: null,
    bio: null,
    releaseDate: null,
    attributes: {},
    ...metadata,
  },
  provenance,
});

describe('merging metadata', () => {
  it('returns the resolved metadata unchanged if nothing else is known', () => {
    const resolved = described({ bio: 'x' }, { bio: 'source' });
    expect(mergeMetadata(undefined, resolved)).toEqual({ ...resolved, conflicts: [], omitted: [] });
  });

  it('fills gaps from the search, and leaves unknown what neither knows', () => {
    const merged = mergeMetadata(
      described(
        { description: 'From search', attributes: { year: 2021, 'a.custom': { deep: [1, null] } } },
        { name: 'source', description: 'source', 'attributes.year': 'inferred' },
      ),
      described(
        { releaseDate: '2021-03-14', attributes: { season: 1, year: null } },
        { releaseDate: 'source' },
      ),
    );
    expect(merged).toEqual({
      metadata: {
        name: 'Paper',
        description: 'From search',
        bio: null,
        releaseDate: '2021-03-14',
        attributes: { season: 1, year: 2021, 'a.custom': { deep: [1, null] } },
      },
      provenance: {
        name: 'source',
        description: 'source',
        releaseDate: 'source',
        'attributes.year': 'inferred',
      },
      conflicts: [],
      omitted: [],
    });
  });

  it('takes the resolved value between equals, and reports the other one', () => {
    const { metadata, provenance, conflicts } = mergeMetadata(
      described({ name: 'Old', attributes: { genres: ['a'] } }, { name: 'source' }),
      described({ name: 'New', attributes: { genres: ['b'] } }, { name: 'source' }),
    );
    expect(metadata).toMatchObject({ name: 'New', attributes: { genres: ['b'] } });
    expect(provenance).toEqual({ name: 'source' });
    expect(conflicts).toEqual([
      { field: 'name', used: 'resolution', other: { value: 'Old', provenance: 'source' } },
      {
        field: 'attributes.genres',
        used: 'resolution',
        other: { value: ['a'], provenance: 'unknown' },
      },
    ]);
  });

  it.each<[Provenance, Provenance, 'search' | 'resolution']>([
    ['source', 'inferred', 'search'],
    ['source', 'unknown', 'search'],
    ['inferred', 'unknown', 'search'],
    ['unknown', 'inferred', 'resolution'],
    ['inferred', 'source', 'resolution'],
    ['source', 'source', 'resolution'],
  ])('between %s and %s takes the better founded value', (was, is, used) => {
    const { metadata, provenance, conflicts } = mergeMetadata(
      described({ bio: 'search' }, { bio: was }),
      described({ bio: 'resolution' }, { bio: is }),
    );
    expect(metadata.bio).toBe(used);
    expect(provenance['bio']).toBe(used === 'search' ? was : is);
    expect(conflicts).toMatchObject([{ field: 'bio', used }]);
  });

  it('keeps the stronger provenance of a value both agree on', () => {
    const { provenance, conflicts } = mergeMetadata(
      described({}, { name: 'source' }),
      described({}, { name: 'inferred' }),
    );
    expect(provenance).toEqual({ name: 'source' });
    expect(conflicts).toEqual([]);
  });

  it('stays within the limits of the SDK, and says what was left out', () => {
    const many = (prefix: string): JsonObject =>
      Object.fromEntries(
        Array.from({ length: ATTRIBUTE_LIMITS.maxKeys - 1 }, (_, i) => [prefix + String(i), i]),
      );
    const merged = mergeMetadata(
      described({ bio: 'kept', attributes: { ...many('a'), year: 2021 } }),
      described({ attributes: { ...many('b'), year: 2021 } }),
    );
    expect(merged.metadata.bio).toBe('kept');
    expect(merged.metadata.attributes).toEqual({ ...many('b'), year: 2021 });
    expect(merged.omitted).toHaveLength(ATTRIBUTE_LIMITS.maxKeys - 1);
    expect(merged.omitted).not.toContain('year');
    expect(attributesSchema.safeParse(merged.metadata.attributes).success).toBe(true);
  });
});
