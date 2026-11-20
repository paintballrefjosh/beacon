import {
  BeaconError,
  sceneModelSchema,
  venueSceneRemoveModel,
  venueSceneSchema,
  venueSceneUpdate,
} from '@beacon/core';
import type { CommandRegistry, SceneChanges, VenueScene } from '@beacon/core';
import { SceneModels, readScene } from '../catalog/scene.js';
import type { ServerContext } from '../services.js';
import { toJsonDoc } from '../undo/doc-json.js';
import { openRigSession } from './rig-support.js';

/** Consecutive scene edits within this window (a slider drag) become one undo step. */
export const SCENE_COALESCE_MS = 1000;

/** What {@link applySceneChanges} needs to know about the stored room models. */
export interface ModelLookup {
  /** The stored model's display name, or `undefined` when there is no such model. */
  name(modelId: string): string | undefined;
}

/**
 * The scene with `changes` applied. Throws `VALIDATION` / `NOT_FOUND` for changes that do not
 * make a valid scene.
 */
export function applySceneChanges(
  current: VenueScene,
  changes: SceneChanges,
  models: ModelLookup,
): VenueScene {
  const merged: Record<string, unknown> = { ...current };

  if (changes.model !== undefined) {
    const { position, rotationDeg, ...simple } = changes.model;
    const base = current.model;
    if (!base && changes.model.modelId === undefined) {
      throw BeaconError.validation(
        'There is no room model yet. Upload one with POST /venue/scene/model.',
      );
    }
    const next: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(simple)) if (value !== undefined) next[key] = value;
    if (position) next['position'] = { ...base?.position, ...stripUndefined(position) };
    if (rotationDeg) next['rotationDeg'] = { ...base?.rotationDeg, ...stripUndefined(rotationDeg) };
    const modelId = next['modelId'];
    if (typeof modelId === 'string' && modelId !== base?.modelId) {
      const storedName = models.name(modelId);
      if (storedName === undefined) {
        throw BeaconError.notFound(
          'Room model not found. Upload it with POST /venue/scene/model.',
          { modelId },
        );
      }
      next['name'] ??= storedName;
    }
    const parsed = sceneModelSchema.safeParse(next);
    if (!parsed.success) {
      throw BeaconError.validation(
        'The changes do not make a valid room model',
        parsed.error.issues.map((issue) => ({
          path: issue.path.map(String),
          message: issue.message,
        })),
      );
    }
    merged['model'] = parsed.data;
  }
  if (changes.haze) {
    merged['haze'] = { ...current.haze, ...stripUndefined(changes.haze) };
  }
  if (changes.floor) {
    const { color, ...rest } = changes.floor;
    const floor: Record<string, unknown> = { ...current.floor, ...stripUndefined(rest) };
    if (color === null) delete floor['color'];
    else if (color !== undefined) floor['color'] = color;
    merged['floor'] = floor;
  }
  return venueSceneSchema.parse(merged);
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Bind `venue.scene.update` and `venue.scene.removeModel`. */
export function registerSceneHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(venueSceneUpdate, (input, ctx) => {
    const s = openRigSession(ctx);
    const models = new SceneModels(s.db);
    const before = s.writer.get('scene', s.venueId) ?? null;
    const current = readScene(s.db, s.venueId);
    const next = applySceneChanges(current, input, {
      name: (id) => models.get(id)?.name,
    });
    s.db.transaction(() =>
      s.writer.put('scene', toJsonDoc({ id: s.venueId, ...next }) as { id: string }, before),
    )();
    ctx.recorder.summary = input.model === undefined ? 'Changed 3D scene' : 'Changed room model';
    ctx.recorder.coalesce = { key: 'venue.scene.update', windowMs: SCENE_COALESCE_MS };
    return next;
  });

  registry.register(venueSceneRemoveModel, (_input, ctx) => {
    const s = openRigSession(ctx);
    const before = s.writer.get('scene', s.venueId) ?? null;
    const current = readScene(s.db, s.venueId);
    if (!current.model) return current;
    const { model: _model, ...rest } = current;
    const next = venueSceneSchema.parse(rest);
    s.db.transaction(() =>
      s.writer.put('scene', toJsonDoc({ id: s.venueId, ...next }) as { id: string }, before),
    )();
    ctx.recorder.summary = 'Removed room model';
    return next;
  });
}
