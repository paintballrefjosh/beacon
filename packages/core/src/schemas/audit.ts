import { z } from 'zod';
import { auditIdSchema, showIdSchema } from '../ids.js';
import { errorCodeSchema } from '../errors.js';
import { actorSummarySchema } from '../commands/actor.js';
import { jsonValueSchema, timestampSchema } from './common.js';

/**
 * What limits did, to filter `limit.hit` entries by: anything (`any`), held or not made (`held`),
 * only listed (`reported`), or allowed because an admin did it (`override`).
 */
export const AUDIT_LIMIT_FILTERS = ['any', 'held', 'reported', 'override'] as const;
export type AuditLimitFilter = (typeof AUDIT_LIMIT_FILTERS)[number];

/** One audit-log row: who ran which command with what input, and what happened. */
export const auditEntrySchema = z.object({
  id: auditIdSchema,
  at: timestampSchema,
  actor: actorSummarySchema,
  command: z.string(),
  showId: showIdSchema.nullable().default(null),
  input: jsonValueSchema.optional(),
  ok: z.boolean(),
  errorCode: errorCodeSchema.optional(),
  /** Whether this entry can be undone by its actor. */
  undoable: z.boolean().default(false),
  durationMs: z.number().min(0).optional(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;
