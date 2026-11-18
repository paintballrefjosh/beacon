import {
  cueIdSchema,
  cuelistIdSchema,
  cueRecordSchema,
  cueSchema,
  defineCommand,
} from '@beacon/core';
import { z } from 'zod';

// The AI review flow (SPEC §11.4, M5). A cue recorded or changed through MCP carries a
// `review` field: `pending` until a person approves it. The shape is declared here, in the web,
// and parsed leniently so the extra field survives next to the core cue schema.

export const reviewActorSchema = z.object({
  kind: z.enum(['user', 'token', 'surface', 'system']),
  id: z.string(),
  displayName: z.string(),
});

export const reviewSchema = z.object({
  status: z.enum(['pending', 'approved']),
  /** Who made the change (the token, shown as the AI's name). */
  by: reviewActorSchema,
  /** When (ISO timestamp). */
  at: z.string(),
  /** The cue as it was before the AI touched it; `null` for a cue the AI created. */
  previous: cueSchema.nullable().default(null),
});
export type Review = z.infer<typeof reviewSchema>;

/** A cue as the API returns it, with the review field kept. */
export const reviewedCueRecordSchema = cueRecordSchema.extend({ review: reviewSchema.optional() });

/** One pending change as `GET /reviews` lists it. */
export const reviewItemSchema = z.object({
  cuelistId: cuelistIdSchema,
  cuelistNumber: z.number(),
  cuelistName: z.string(),
  cueId: cueIdSchema,
  cueNumber: z.string(),
  cueName: z.string(),
  review: reviewSchema,
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const reviewsResponseSchema = z.object({ items: z.array(reviewItemSchema) });

/** Stable id of a review item (a cue is in at most one cuelist). */
export const reviewKey = (item: Pick<ReviewItem, 'cuelistId' | 'cueId'>): string =>
  `${item.cuelistId}:${item.cueId}`;

/**
 * The review of a cue as parsed from the API (`undefined` for a cue nobody reviews). Reads the
 * field from the loose cue, so it works whether or not the core cue type declares it.
 */
export function reviewOf(cue: object | null | undefined): Review | undefined {
  if (!cue || !('review' in cue)) return undefined;
  const parsed = reviewSchema.safeParse((cue as { review?: unknown }).review);
  return parsed.success ? parsed.data : undefined;
}

export const isPending = (cue: object | null | undefined): boolean =>
  reviewOf(cue)?.status === 'pending';

/** Does this change event come from an AI assistant (an MCP client)? */
export function isAiChange(event: { actor: { via: string } }): boolean {
  return event.actor.via === 'mcp';
}

// The commands (`program.edit`, undoable). Declared here with the shape the server contract
// gives; they are plain data, so the typed client runs them by name.

const reviewInput = z.object({
  cuelistId: cuelistIdSchema,
  cueIds: z.array(cueIdSchema).min(1),
});
const reviewOutput = z.looseObject({});

const reviewCommand = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

export const cueApprove = defineCommand({
  ...reviewCommand,
  name: 'cue.approve',
  title: 'Approve AI changes',
  description: 'Approve cues an AI assistant recorded or changed.',
  input: reviewInput,
  output: reviewOutput,
});

export const cueReject = defineCommand({
  ...reviewCommand,
  name: 'cue.reject',
  title: 'Reject AI changes',
  description: 'Undo what an AI assistant did to the cues: restore them, or delete new cues.',
  input: reviewInput,
  output: reviewOutput,
});
