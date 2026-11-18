import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cuelistIdSchema, cueIdSchema } from '../../ids.js';
import { cueNumberSchema, cueReviewSchema } from '../../schemas/cuelist.js';

// Review of cues an AI client changed (SPEC §11, M5). A cue created or modified by an MCP
// actor carries `review: { status: 'pending', ... }` (when the `mcp.requireReview` setting is
// on, the default). Pending cues play normally; the review is informational. A human approves
// (keeps the values) or rejects (restores the previous cue, or deletes a new one).
//
// An AI cannot approve its own work: both commands refuse `via: 'mcp'` actors and are not
// offered as MCP tools (`mcp: false`).

const review = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  mcp: false,
} as const;

const reviewInput = z.object({
  cuelistId: cuelistIdSchema,
  cueIds: z.array(cueIdSchema).min(1).max(1000),
});

export const cueApprove = defineCommand({
  ...review,
  name: 'cue.approve',
  title: 'Approve cues',
  description:
    'Approve cues an AI client recorded or changed: their review state is removed and the ' +
    'values are kept. Every cue must be pending review (CONFLICT otherwise; nothing changes ' +
    'when any id fails). Not available to MCP clients.',
  input: reviewInput,
  output: z.object({ cuelistId: cuelistIdSchema, cueIds: z.array(cueIdSchema) }),
});

export const cueReject = defineCommand({
  ...review,
  name: 'cue.reject',
  title: 'Reject cues',
  destructive: true,
  description:
    'Reject cues an AI client recorded or changed: each cue goes back to how it was before the ' +
    'first pending change, or is deleted when it did not exist before. CONFLICT when a cue is ' +
    "not pending, or when restoring would reuse another cue's number (nothing changes then). " +
    'Not available to MCP clients.',
  input: reviewInput,
  output: z.object({
    cuelistId: cuelistIdSchema,
    /** Cues restored to their previous version. */
    restored: z.array(cueIdSchema),
    /** New cues that were deleted. */
    deleted: z.array(cueIdSchema),
  }),
});

/** One cue waiting for review (`GET /reviews`). */
export const reviewItemSchema = z.object({
  cuelistId: cuelistIdSchema,
  cuelistNumber: z.number().int(),
  cuelistName: z.string(),
  cueId: cueIdSchema,
  cueNumber: cueNumberSchema,
  cueName: z.string(),
  review: cueReviewSchema,
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

/** `GET /reviews`: the open show's pending reviews, newest first. */
export const reviewListSchema = z.object({ items: z.array(reviewItemSchema) });
export type ReviewList = z.infer<typeof reviewListSchema>;

export const reviewCommands = [cueApprove, cueReject] as const;
