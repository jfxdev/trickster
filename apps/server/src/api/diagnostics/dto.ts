import { categorySchema } from '@trickstarr/sdk';
import { z } from 'zod';
import { EXECUTION_ERROR_CODES } from '../../application/execution/provider-executor.js';
import {
  DIAGNOSTIC_PAGE_SIZE,
  OPERATIONS,
  RECENT_FAILURE_LIMIT,
} from '../../application/provider-diagnostics.js';
import { named } from '../schema.js';

const count = z.int().min(0);
const operation = z.enum(OPERATIONS);
const retryAfterMs = z.number().min(0).nullable();

export const diagnosticStatus = named(
  'ProviderDiagnosticStatus',
  z.object({
    version: z.string(),
    lifecycle: z.enum(['ready', 'draining', 'stopped', 'disabled']),
    manifestValid: z
      .boolean()
      .describe('The registered manifest satisfies the current SDK schema and version.'),
    active: count,
    abandoned: count,
    circuit: z
      .object({
        state: z.enum(['closed', 'open', 'half-open']),
        retryAfterMs,
        active: count,
        queued: count,
      })
      .nullable(),
    metrics: z.array(
      z.object({
        operation,
        count,
        succeeded: count,
        totalMs: z.number().min(0),
        maxMs: z.number().min(0),
      }),
    ),
    errors: z
      .array(
        z.object({
          operation,
          code: z.enum(EXECUTION_ERROR_CODES),
          at: count,
        }),
      )
      .max(RECENT_FAILURE_LIMIT)
      .describe('Newest first. Timestamps are Unix milliseconds.'),
  }),
);
export type DiagnosticStatusDto = z.output<typeof diagnosticStatus>;

export const diagnosticRequest = named(
  'ProviderDiagnosticRequest',
  z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('health') }),
    z.strictObject({
      action: z.literal('search'),
      title: z.string().min(1).max(200),
      category: categorySchema,
    }),
    z.strictObject({ action: z.literal('reset') }),
  ]),
  {
    examples: [
      { action: 'health' },
      { action: 'search', title: 'The Paper Lighthouse', category: 'movie' },
      { action: 'reset' },
    ],
  },
);
export type DiagnosticRequestDto = z.output<typeof diagnosticRequest>;

export const diagnosticResult = named(
  'ProviderDiagnosticResult',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('health'),
      status: z.enum(['healthy', 'degraded', 'unavailable']),
      checkedAt: count,
    }),
    z.object({
      kind: z.literal('search'),
      count: count.max(DIAGNOSTIC_PAGE_SIZE),
      hasMore: z.boolean(),
    }),
    z.object({
      kind: z.literal('reset'),
      status: z.enum(['reset', 'unchanged', 'busy', 'cooldown', 'protected', 'unavailable']),
    }),
    z.object({
      kind: z.literal('failure'),
      code: z.enum(EXECUTION_ERROR_CODES),
      message: z.string(),
      retryAfterMs,
    }),
  ]),
);
export type DiagnosticResultDto = z.output<typeof diagnosticResult>;
