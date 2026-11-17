import { BeaconError, planBackgroundSchema, venuePlanSchema, venueSetPlan } from '@beacon/core';
import type { CommandRegistry, PlanChanges, VenuePlan } from '@beacon/core';
import { PlanImages, readPlan } from '../catalog/plan.js';
import type { ServerContext } from '../services.js';
import { toJsonDoc } from '../undo/doc-json.js';
import { openRigSession } from './rig-support.js';

/** Consecutive plan edits within this window (a slider drag) become one undo step. */
export const PLAN_COALESCE_MS = 1000;

/**
 * The plan with `changes` applied. `imageExists` is asked about a new background image id.
 * Throws `VALIDATION` / `NOT_FOUND` for changes that do not make a valid plan.
 */
export function applyPlanChanges(
  current: VenuePlan,
  changes: PlanChanges,
  imageExists: (imageId: string) => boolean,
): VenuePlan {
  const { background: backgroundChanges, ...fields } = changes;
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) merged[key] = value;

  if (backgroundChanges === null) {
    delete merged['background'];
  } else if (backgroundChanges !== undefined) {
    const next: Record<string, unknown> = { ...current.background };
    for (const [key, value] of Object.entries(backgroundChanges)) {
      if (value !== undefined) next[key] = value;
    }
    const parsed = planBackgroundSchema.safeParse(next);
    if (!parsed.success) {
      throw BeaconError.validation(
        'A new background needs imageId, x, y, widthM and heightM. Upload the image with POST /plan/background.',
        parsed.error.issues.map((issue) => ({
          path: issue.path.map(String),
          message: issue.message,
        })),
      );
    }
    if (parsed.data.imageId !== current.background?.imageId && !imageExists(parsed.data.imageId)) {
      throw BeaconError.notFound(
        'Background image not found. Upload it with POST /plan/background.',
        {
          imageId: parsed.data.imageId,
        },
      );
    }
    merged['background'] = parsed.data;
  }
  return venuePlanSchema.parse(merged);
}

/** Bind `venue.setPlan`. */
export function registerPlanHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(venueSetPlan, (input, ctx) => {
    const s = openRigSession(ctx);
    const images = new PlanImages(s.db);
    const before = s.writer.get('plan', s.venueId) ?? null;
    const current = readPlan(s.db, s.venueId);
    const next = applyPlanChanges(current, input, (id) => images.has(id));
    s.db.transaction(() =>
      s.writer.put('plan', toJsonDoc({ id: s.venueId, ...next }) as { id: string }, before),
    )();
    ctx.recorder.summary =
      input.background === undefined ? 'Changed plan' : 'Changed plan background';
    ctx.recorder.coalesce = { key: 'venue.setPlan', windowMs: PLAN_COALESCE_MS };
    return next;
  });
}
