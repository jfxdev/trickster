import { z } from 'zod';
import { MAX_PAGE_SIZE } from './query.js';

/** Limits the source asks for. The runtime may be stricter and always enforces its own ceilings. */
export const ratePolicySchema = z
  .strictObject({
    requestsPerSecond: z.number().positive().max(100),
    burst: z.int().min(1).max(100),
    maxConcurrency: z.int().min(1).max(16),
  })
  .readonly();
export type RatePolicy = z.output<typeof ratePolicySchema>;

const ttlSchema = z.int().min(0).max(86_400);

/** Cache hints. The application owns caching and may shorten or ignore them. */
export const cachePolicySchema = z
  .strictObject({
    searchTtlSeconds: ttlSchema,
    emptyTtlSeconds: ttlSchema,
    healthTtlSeconds: ttlSchema,
  })
  .readonly();
export type CachePolicy = z.output<typeof cachePolicySchema>;

const maxPageSize = z.int().min(1).max(MAX_PAGE_SIZE);

export const paginationSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }).readonly(),
  z.strictObject({ mode: z.literal('cursor'), maxPageSize }).readonly(),
  z.strictObject({ mode: z.literal('page'), maxPageSize }).readonly(),
]);
export type PaginationCapabilities = z.output<typeof paginationSchema>;
