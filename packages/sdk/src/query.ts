import { z } from 'zod';
import { yearSchema } from './metadata.js';
import { cursorSchema } from './opaque.js';
import { displayText } from './text.js';

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

export const languageTagSchema = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Z][a-z]{3})?(-(?:[A-Z]{2}|\d{3}))?$/);

const baseQuery = {
  title: displayText(200),
  aliases: z.array(displayText(200)).max(10).default([]).readonly(),
  year: yearSchema.nullable().default(null),
  language: languageTagSchema.nullable().default(null),
  pageSize: z.int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: cursorSchema.nullable().default(null),
};

export const searchQuerySchema = z.discriminatedUnion('category', [
  z.strictObject({ category: z.literal('movie'), ...baseQuery }).readonly(),
  z
    .strictObject({
      category: z.literal('series'),
      ...baseQuery,
      season: z.int().min(0).max(999).nullable().default(null),
      episode: z.int().min(0).max(9999).nullable().default(null),
    })
    .readonly(),
  z.strictObject({ category: z.literal('game'), ...baseQuery }).readonly(),
]);

/** Validated query handed to a provider. */
export type SearchQuery = z.output<typeof searchQuerySchema>;
/** Query before defaults are applied. */
export type SearchQueryInput = z.input<typeof searchQuerySchema>;
