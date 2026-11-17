import { z } from 'zod';
import { auditIdSchema, showIdSchema } from '../ids.js';
import { errorCodeSchema } from '../errors.js';
import { actorSummarySchema } from '../commands/actor.js';
import { jsonValueSchema, timestampSchema } from './common.js';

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
