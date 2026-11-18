import {
  BeaconError,
  cueApprove,
  cueRecordSchema,
  cueReject,
  cueNumberToHundredths,
} from '@beacon/core';
import type {
  CommandRegistry,
  CueRecord,
  CueRecordWithoutReview,
  ReviewItem,
  ReviewList,
} from '@beacon/core';
import type { ServerContext, Services } from '../services.js';
import { openProgramReader, openProgramSession, plural } from './program-support.js';
import type { ProgramSession } from './program-support.js';
import { stripReview } from './review.js';
import { listSome } from './rig-support.js';

/** Every cue of the open show that waits for review, newest first (`GET /reviews`). */
export function listReviews(services: Services): ReviewList {
  if (!services.system.settings.currentShowId) return { items: [] };
  const { program } = openProgramReader(services);
  const items: ReviewItem[] = [];
  for (const list of program.cuelists()) {
    for (const cue of program.cues(list.id)) {
      if (!cue.review) continue;
      items.push({
        cuelistId: list.id,
        cuelistNumber: list.number,
        cuelistName: list.name,
        cueId: cue.id,
        cueNumber: cue.number,
        cueName: cue.name,
        review: cue.review,
      });
    }
  }
  items.sort((a, b) => (a.review.at < b.review.at ? 1 : a.review.at > b.review.at ? -1 : 0));
  return { items };
}

function refuseMcp(ctx: ServerContext, what: string): void {
  if (ctx.actor.via === 'mcp') {
    throw BeaconError.forbidden(
      `An MCP client cannot ${what} cues: a person has to review AI-made changes in Beacon`,
    );
  }
}

/** The pending cues named by `cueIds` in the cuelist; throws without changing anything. */
function pendingCues(s: ProgramSession, cuelistId: string, cueIds: readonly string[]): CueRecord[] {
  if (!s.program.cuelist(cuelistId)) {
    throw BeaconError.notFound('Cuelist not found', { cuelistId });
  }
  const ids = [...new Set(cueIds)];
  const found = ids.map((id) => s.program.cue(id));
  const missing = ids.filter((id, i) => !found[i] || found[i]?.cuelistId !== cuelistId);
  if (missing.length > 0) {
    throw BeaconError.notFound(
      `Unknown cue${missing.length === 1 ? '' : 's'} in this cuelist: ${listSome(missing)}`,
      { ids: missing },
    );
  }
  const cues = found as CueRecord[];
  const notPending = cues.filter((c) => c.review?.status !== 'pending');
  if (notPending.length > 0) {
    throw BeaconError.conflict(
      `${plural(notPending.length, 'cue')} not waiting for review: ${listSome(
        notPending.map((c) => c.number),
      )}`,
      { cueIds: notPending.map((c) => c.id) },
    );
  }
  return cues;
}

/** Bind `cue.approve` and `cue.reject`. */
export function registerReviewHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(cueApprove, (input, ctx) => {
    refuseMcp(ctx, 'approve');
    const s = openProgramSession(ctx);
    const cues = pendingCues(s, input.cuelistId, input.cueIds);
    s.atomic(() =>
      s.showWriter.putMany(
        'cues',
        cues.map((before) => ({ after: stripReview(before), before })),
      ),
    );
    ctx.recorder.summary = `Approved ${plural(cues.length, 'cue')}`;
    return { cuelistId: input.cuelistId, cueIds: cues.map((c) => c.id) };
  });

  registry.register(cueReject, (input, ctx) => {
    refuseMcp(ctx, 'reject');
    const s = openProgramSession(ctx);
    const cues = pendingCues(s, input.cuelistId, input.cueIds);
    const siblings = s.program.cues(input.cuelistId);
    const doomed = new Set(cues.filter((c) => !c.review?.previous).map((c) => c.id));

    // Restoring must not collide with the number of a cue that stays.
    const stay = siblings.filter((c) => !doomed.has(c.id));
    const restoring = cues.filter((c) => c.review?.previous);
    const taken = new Map(stay.map((c) => [cueNumberToHundredths(c.number), c.id]));
    for (const cue of restoring) {
      const previous = cue.review?.previous as CueRecordWithoutReview;
      const owner = taken.get(cueNumberToHundredths(previous.number));
      if (owner !== undefined && owner !== cue.id && !restoring.some((c) => c.id === owner)) {
        throw BeaconError.conflict(
          `Cannot restore cue ${previous.number}: another cue now uses that number`,
          { cueId: cue.id, number: previous.number },
        );
      }
    }

    const relinked = siblings
      .filter((c) => !doomed.has(c.id) && c.link && doomed.has(c.link.cueId))
      .map((cue) => {
        const { link: _link, ...rest } = cue;
        return { after: rest, before: cue };
      });
    s.atomic(() => {
      s.showWriter.putMany('cues', relinked);
      s.showWriter.putMany(
        'cues',
        restoring.map((before) => ({
          after: cueRecordSchema.parse(before.review?.previous),
          before,
        })),
      );
      s.showWriter.remove(
        'cues',
        cues.filter((c) => doomed.has(c.id)).map((cue) => ({ id: cue.id, before: cue })),
      );
    });
    ctx.recorder.summary = `Rejected ${plural(cues.length, 'cue')}`;
    return {
      cuelistId: input.cuelistId,
      restored: restoring.map((c) => c.id),
      deleted: cues.filter((c) => doomed.has(c.id)).map((c) => c.id),
    };
  });
}
