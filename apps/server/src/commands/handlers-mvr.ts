import { BeaconError, newId, venueImportMvr, venueSceneSchema } from '@beacon/core';
import type { CommandRegistry } from '@beacon/core';
import { ImportError, parseMvr } from '@beacon/fixtures';
import type { MvrDocument } from '@beacon/fixtures';
import { ProfileResources, SceneModels, readScene } from '../catalog/scene.js';
import { planMvr } from '../mvr/plan.js';
import type { ServerContext } from '../services.js';
import { toJsonDoc } from '../undo/doc-json.js';
import { openRigSession } from './rig-support.js';

/** Read an uploaded MVR file, turning a bad archive into a validation error. */
export function readMvrUpload(bytes: Uint8Array): MvrDocument {
  try {
    return parseMvr(bytes);
  } catch (error) {
    if (error instanceof ImportError) throw BeaconError.validation(error.message);
    throw error;
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Bind `venue.importMvr`. */
export function registerMvrHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(venueImportMvr, (input, ctx) => {
    const s = openRigSession(ctx);
    const { uploadId, ...options } = input;
    const upload = ctx.services.uploads.mvr.get(uploadId);
    if (!upload) {
      throw BeaconError.notFound(
        'The uploaded MVR file was not found (uploads are kept for 30 minutes). Upload it again with POST /venue/import/mvr.',
        { uploadId },
      );
    }
    const doc = readMvrUpload(upload.bytes);
    const plan = planMvr({
      doc,
      options,
      profiles: s.rig.profiles(),
      fixtures: s.rig.fixtures(),
      maxModelBytes: ctx.services.maxModelBytes,
    });
    if (options.dryRun) return { ...plan.preview, dryRun: true, applied: false };

    const models = new SceneModels(s.db);
    const resources = new ProfileResources(s.db);
    s.db.transaction(() => {
      if (plan.newProfiles.length > 0) {
        s.writer.putMany(
          'profiles',
          plan.newProfiles.map((p) => ({ after: p.profile, before: null })),
        );
        for (const { profile, images } of plan.newProfiles) {
          for (const image of images) {
            resources.put(profile.id, {
              name: image.name,
              mime: image.mime,
              bytes: Buffer.from(image.bytes),
            });
          }
        }
      }
      if (plan.writes.length > 0) s.writer.putMany('fixtures', plan.writes);
      if (plan.room) {
        const modelId = newId();
        models.put(
          {
            id: modelId,
            name: plan.room.name,
            format: 'glb',
            bytes: Buffer.from(plan.room.glb),
          },
          new Date(ctx.services.now()).toISOString(),
        );
        const before = s.writer.get('scene', s.venueId) ?? null;
        const current = readScene(s.db, s.venueId);
        // The merged scene is y-up glTF in meters, so the placement is the identity.
        const next = venueSceneSchema.parse({
          ...current,
          model: {
            modelId,
            name: plan.room.name,
            position: { x: 0, y: 0, z: 0 },
            rotationDeg: { x: 0, y: 0, z: 0 },
            scale: 1,
            units: 'm',
            upAxis: 'y',
            visible: true,
          },
        });
        s.writer.put('scene', toJsonDoc({ id: s.venueId, ...next }) as { id: string }, before);
      }
    })();

    const { add, update } = plan.preview.summary;
    ctx.recorder.summary =
      `Imported MVR: ${plural(add, 'fixture')} added` +
      (update > 0 ? `, ${update} updated` : '') +
      (plan.room ? ', room model' : '');
    return { ...plan.preview, dryRun: false, applied: true };
  });
}
