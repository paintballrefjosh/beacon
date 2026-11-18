import { cueRecordBaseSchema, cueRecordSchema } from '@beacon/core';
import type { CueRecord, CueRecordWithoutReview } from '@beacon/core';
import type { ServerContext } from '../services.js';
import { deepEqual, toJsonDoc } from '../undo/doc-json.js';

/** A cue without its review state. */
export function stripReview(cue: CueRecord): CueRecordWithoutReview {
  const { review: _review, ...rest } = cue;
  return cueRecordBaseSchema.parse(rest);
}

/** Does this call have to leave the cues it writes pending review? (`via: 'mcp'` + setting.) */
export function reviewRequired(ctx: ServerContext): boolean {
  return ctx.actor.via === 'mcp' && ctx.services.system.settings.get('mcp.requireReview');
}

/**
 * The cue as it must be stored after `ctx.actor` wrote `next` over `before` (null for a new
 * cue). MCP actors leave the cue `pending`:
 *
 * - `previous` is the cue as it was before the FIRST pending change (null for a new cue); later
 *   AI edits keep it;
 * - `by` / `at` describe the latest AI change, so the review queue is ordered by recency.
 *
 * Everyone else's edits leave the review state as it is (`next` already carries `before`'s
 * `review`, because handlers spread the stored cue): a human editing a pending cue leaves it
 * pending. An AI call that changes nothing does not (re)open a review.
 */
export function stampReview(
  ctx: ServerContext,
  next: CueRecord,
  before: CueRecord | null,
): CueRecord {
  if (!reviewRequired(ctx)) return next;
  const base = stripReview(next);
  if (before && deepEqual(toJsonDoc(base), toJsonDoc(stripReview(before)))) return next;
  const { actor, services } = ctx;
  const previous = before?.review ? before.review.previous : before ? stripReview(before) : null;
  return cueRecordSchema.parse({
    ...base,
    review: {
      status: 'pending',
      by: { kind: actor.kind, id: actor.id, displayName: actor.displayName },
      at: new Date(services.now()).toISOString(),
      previous,
    },
  });
}
