import { z } from 'zod';
import { retryHintSchema } from './errors.js';
import { displayText } from './text.js';

/** Operational state of a source, owned by the application. Not the same as service liveness. */
export const SOURCE_HEALTH = [
  'healthy',
  'degraded',
  'rate-limited',
  'blocked',
  'unavailable',
  'disabled',
] as const;
export type SourceHealth = (typeof SOURCE_HEALTH)[number];

/** Result of a provider's own health probe. */
export const providerHealthSchema = z
  .strictObject({
    status: z.enum(['healthy', 'degraded', 'unavailable']),
    checkedAt: z.int().min(0),
    message: displayText(500).optional(),
    retry: retryHintSchema.optional(),
  })
  .readonly();
export type ProviderHealth = z.output<typeof providerHealthSchema>;
