import { z } from 'zod';

export const configSchema = z.strictObject({
  /** Upper bound on releases requested per page. */
  maxResults: z.int().min(1).max(50).default(50),
});
export type MockConfig = z.output<typeof configSchema>;

const text = z.string();
const count = z.int().min(0);

/** The synthetic source's item shape. */
export const sourceItemSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  category: z.enum(['movie', 'series', 'game']),
  title: text,
  description: text.nullable(),
  synopsis: text.nullable(),
  /** `YYYY-MM-DD`, or only `YYYY` when the day is not known. */
  released: z
    .string()
    .regex(/^\d{4}(-\d{2}-\d{2})?$/)
    .nullable(),
  infoHash: text.nullable(),
  bytes: count.nullable(),
  seeders: count.nullable(),
  languages: z.array(text).optional(),
  season: count.optional(),
  episode: count.optional(),
  platform: text.optional(),
});
export type SourceItem = z.output<typeof sourceItemSchema>;

export const sourceSearchSchema = z.object({
  results: z.array(sourceItemSchema),
  next: z.int().min(2).nullable(),
  total: count.nullable(),
});

export const sourceDetailSchema = sourceItemSchema.extend({ magnet: text });

export const sourceHealthSchema = z.object({ status: z.enum(['ok', 'degraded']) });
