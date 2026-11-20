import { z } from 'zod';
import { SCENE_UNITS } from '../geometry.js';
import { hexColorSchema, vec3Schema } from './common.js';

export const sceneUnitSchema = z.enum(SCENE_UNITS);

/**
 * The room model of a venue's 3D view (SPEC §16 M9): one glTF/GLB file stored in the venue and
 * placed with the transform below.
 *
 * **Transform.** For a vertex `v` of the file (its own units and up axis):
 *
 *     p_beacon = position + R(rotationDeg) * ( scale * unitMeters(units) * A(upAxis) * v )
 *
 * 1. `units`: the file's unit -> meters (`m` 1, `cm` 0.01, `mm` 0.001, `in` 0.0254, `ft` 0.3048).
 * 2. `upAxis`: `'y'` (the glTF standard) maps the file to Beacon's z-up frame with
 *    `A(y) = (x, y, z) -> (x, -z, y)`; `'z'` means the file was authored z-up like Beacon and
 *    `A(z)` is the identity.
 * 3. `scale`: a uniform factor on top of the units (1 = as authored).
 * 4. `rotationDeg`: Beacon's rotation convention `R = Rz(z) * Ry(y) * Rx(x)` (degrees,
 *    right-handed, applied about the world axes in the order x, y, z), the same as fixture
 *    `rotation`.
 * 5. `position`: meters in Beacon's frame (origin downstage centre, x audience-right, y
 *    upstage, z up).
 *
 * **Axis mapping Beacon <-> glTF.** Beacon is z-up, glTF is y-up; both are right-handed
 * and in meters. `beaconToGltf(x, y, z) = (x, z, -y)` and `gltfToBeacon(x, y, z) = (x, -z, y)`
 * (exported from `@beacon/core`): Beacon `+y` (upstage, away from the audience) is glTF `-z`,
 * the way a default glTF camera looks. A three.js scene that maps every Beacon point with
 * `beaconToGltf` can place the model with `sceneModelMatrix(model, 'gltf')`; one that draws
 * Beacon z-up uses `sceneModelMatrix(model, 'beacon')`.
 */
export const sceneModelSchema = z.object({
  /** The stored file (`GET /venue/scene/model/{modelId}`). */
  modelId: z.uuid(),
  /** Display name, usually the original file name. */
  name: z.string().trim().min(1).max(200),
  position: vec3Schema.default({ x: 0, y: 0, z: 0 }),
  rotationDeg: vec3Schema.default({ x: 0, y: 0, z: 0 }),
  /** Uniform scale on top of `units`. */
  scale: z.number().positive().max(10_000).default(1),
  units: sceneUnitSchema.default('m'),
  upAxis: z.enum(['y', 'z']).default('y'),
  visible: z.boolean().default(true),
});
export type SceneModel = z.infer<typeof sceneModelSchema>;

/** Haze in the room: makes beams visible. `density` 0 (none) .. 1 (thick). */
export const sceneHazeSchema = z.object({
  enabled: z.boolean().default(false),
  density: z.number().min(0).max(1).default(0.3),
});
export type SceneHaze = z.infer<typeof sceneHazeSchema>;

/** The floor drawn under the stage. `color` is `#rrggbb`; unset = the viewer's default. */
export const sceneFloorSchema = z.object({
  visible: z.boolean().default(true),
  color: hexColorSchema.optional(),
});
export type SceneFloor = z.infer<typeof sceneFloorSchema>;

/** The 3D scene settings of a venue. Defaults apply to a venue that never changed them. */
export const venueSceneSchema = z.object({
  model: sceneModelSchema.optional(),
  haze: sceneHazeSchema.default({ enabled: false, density: 0.3 }),
  floor: sceneFloorSchema.default({ visible: true }),
});
export type VenueScene = z.infer<typeof venueSceneSchema>;

/** A room model file stored in the venue, as `POST /venue/scene/model` reports it. */
export const storedModelSchema = z.object({
  modelId: z.uuid(),
  name: z.string(),
  bytes: z.number().int().min(0),
  /** `glb` (binary) or `gltf` (JSON with embedded buffers). */
  format: z.enum(['glb', 'gltf']),
});
export type StoredModel = z.infer<typeof storedModelSchema>;
