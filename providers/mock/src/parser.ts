import {
  ProviderError,
  type ArtifactInput,
  type Provenance,
  type ReleaseCandidateInput,
  type ScraperResponse,
} from '@trickstarr/sdk';
import type { z } from 'zod';
import type { SourceItem } from './schemas.js';

export function refFor(id: string): string {
  return `mock:v1:${id}`;
}

export function parseBody<T>(response: ScraperResponse, schema: z.ZodType<T>): T {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(response.body));
  } catch (cause) {
    throw new ProviderError('PARSE_FAILED', 'The source did not return JSON', { cause });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ProviderError('PARSE_FAILED', 'The source response has an unexpected shape', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function describe(item: SourceItem) {
  const released = item.released ?? '';
  const releaseDate = released.length === 10 ? released : null;
  const attributes = {
    // An imprecise date stays null; the known year is kept as an attribute.
    ...(released.length === 4 ? { year: Number(released) } : {}),
    ...(item.languages === undefined ? {} : { languages: item.languages }),
    ...(item.season === undefined ? {} : { season: item.season }),
    ...(item.episode === undefined ? {} : { episode: item.episode }),
    ...(item.platform === undefined ? {} : { platform: item.platform }),
  };
  const metadata = {
    name: item.title,
    description: item.description,
    bio: item.synopsis,
    releaseDate,
    attributes,
  };
  const provenance: Record<string, Provenance> = {};
  for (const field of ['name', 'description', 'bio', 'releaseDate'] as const) {
    if (metadata[field] !== null) provenance[field] = 'source';
  }
  for (const key of Object.keys(attributes)) provenance[`attributes.${key}`] = 'source';
  if (item.infoHash !== null) provenance['infoHash'] = 'source';
  return { metadata, provenance };
}

export function toCandidate(item: SourceItem): ReleaseCandidateInput {
  const { metadata, provenance } = describe(item);
  return {
    ref: refFor(item.id),
    category: item.category,
    metadata,
    infoHash: item.infoHash,
    sizeBytes: item.bytes,
    seeders: item.seeders,
    provenance: {
      ...provenance,
      ...(item.bytes === null ? {} : { sizeBytes: 'source' as const }),
      ...(item.seeders === null ? {} : { seeders: 'source' as const }),
    },
  };
}

export function toArtifact(item: SourceItem, magnet: string): ArtifactInput {
  const { metadata, provenance } = describe(item);
  return {
    type: 'magnet',
    uri: magnet,
    category: item.category,
    metadata,
    infoHash: item.infoHash,
    expiresAt: null,
    provenance,
  };
}
