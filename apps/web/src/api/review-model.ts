import {
  cueApprove,
  cueRecordSchema,
  cueReject,
  cueReviewSchema,
  reviewItemSchema,
  reviewListSchema,
} from '@beacon/core';
import { z } from 'zod';
import type { CueReview, ReviewItem as CoreReviewItem } from '@beacon/core';

// The AI review flow (SPEC §11.4, M5). A cue recorded or changed through MCP carries a
// `review` field: `pending` until a person approves it. Shapes and commands come from core.

export const reviewSchema = cueReviewSchema;
export type Review = CueReview;
export const reviewActorSchema = cueReviewSchema.shape.by;

/** A cue as the API returns it, with the review field. */
export const reviewedCueRecordSchema = cueRecordSchema.extend({
  /** Ids of tracked effects this tracking cue stops (absent on cues without any). */
  stopEffects: z.array(z.string()).optional(),
});

/** One pending change as `GET /reviews` lists it. */
export { reviewItemSchema };
export type ReviewItem = CoreReviewItem;
export const reviewsResponseSchema = reviewListSchema;

export { cueApprove, cueReject };

/** Stable id of a review item (a cue is in at most one cuelist). */
export const reviewKey = (item: Pick<ReviewItem, 'cuelistId' | 'cueId'>): string =>
  `${item.cuelistId}:${item.cueId}`;

/** The review of a cue as parsed from the API (`undefined` for a cue nobody reviews). */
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
