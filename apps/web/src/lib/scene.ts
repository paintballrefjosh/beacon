import { SCENE_UNITS, sceneModelMatrix } from '@beacon/core';
import type { SceneChanges, SceneModel, SceneUnit, VenueScene, Vec3 } from '@beacon/core';

export { SCENE_UNITS };

/** Size limits of the upload routes (the server enforces them too). */
export const MAX_MODEL_BYTES = 50 * 1024 * 1024;
export const MAX_MVR_BYTES = 100 * 1024 * 1024;

/** An axis-aligned box in the model file's own coordinates (its units, its up axis). */
export interface ModelBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export type FileProblem = 'format' | 'empty' | 'tooLarge';

/** What is wrong with a room model file before it is sent, or `null`. */
export function checkModelFile(file: { name: string; size: number }): FileProblem | null {
  if (!/\.(glb|gltf)$/i.test(file.name)) return 'format';
  if (file.size === 0) return 'empty';
  if (file.size > MAX_MODEL_BYTES) return 'tooLarge';
  return null;
}

/** What is wrong with an MVR file before it is sent, or `null`. */
export function checkMvrFile(file: { name: string; size: number }): FileProblem | null {
  if (!/\.mvr$/i.test(file.name)) return 'format';
  if (file.size === 0) return 'empty';
  if (file.size > MAX_MVR_BYTES) return 'tooLarge';
  return null;
}

type VecChanges = { x?: number | undefined; y?: number | undefined; z?: number | undefined };

const mergeVec = (a: VecChanges | undefined, b: VecChanges | undefined): VecChanges | undefined => {
  if (!a) return b;
  if (!b) return a;
  const out: VecChanges = { ...a };
  for (const axis of ['x', 'y', 'z'] as const) if (b[axis] !== undefined) out[axis] = b[axis];
  return out;
};

/** Two partial scene changes as one (later fields win), for coalescing edits before they are sent. */
export function mergeSceneChanges(a: SceneChanges | null, b: SceneChanges): SceneChanges {
  if (!a) return b;
  const out: SceneChanges = {};
  if (a.model || b.model) {
    const model = { ...a.model, ...b.model };
    const position = mergeVec(a.model?.position, b.model?.position);
    const rotationDeg = mergeVec(a.model?.rotationDeg, b.model?.rotationDeg);
    if (position) model.position = position;
    if (rotationDeg) model.rotationDeg = rotationDeg;
    out.model = model;
  }
  if (a.haze || b.haze) out.haze = { ...a.haze, ...b.haze };
  if (a.floor || b.floor) out.floor = { ...a.floor, ...b.floor };
  return out;
}

const vec = (base: Vec3, change: VecChanges | undefined): Vec3 => ({
  x: change?.x ?? base.x,
  y: change?.y ?? base.y,
  z: change?.z ?? base.z,
});

/**
 * The scene after `changes`, as the server will report it: used to show an edit at once, before
 * the debounced command has been answered. Fields that cannot apply (a model edit with no
 * model) are ignored.
 */
export function applySceneChanges(scene: VenueScene, changes: SceneChanges): VenueScene {
  const next: VenueScene = { ...scene };
  const m = changes.model;
  if (m && scene.model) {
    const model: SceneModel = { ...scene.model };
    if (m.name !== undefined) model.name = m.name;
    if (m.scale !== undefined) model.scale = m.scale;
    if (m.units !== undefined) model.units = m.units;
    if (m.upAxis !== undefined) model.upAxis = m.upAxis;
    if (m.visible !== undefined) model.visible = m.visible;
    if (m.position) model.position = vec(scene.model.position, m.position);
    if (m.rotationDeg) model.rotationDeg = vec(scene.model.rotationDeg, m.rotationDeg);
    next.model = model;
  }
  if (changes.haze) {
    next.haze = { ...scene.haze };
    if (changes.haze.enabled !== undefined) next.haze.enabled = changes.haze.enabled;
    if (changes.haze.density !== undefined) next.haze.density = changes.haze.density;
  }
  if (changes.floor) {
    const floor = { ...scene.floor };
    if (changes.floor.visible !== undefined) floor.visible = changes.floor.visible;
    if (changes.floor.color === null) delete floor.color;
    else if (changes.floor.color !== undefined) floor.color = changes.floor.color;
    next.floor = floor;
  }
  return next;
}

/** The model's box in Beacon's frame (meters, z up) for a placement at the origin. */
function beaconExtent(
  bounds: ModelBounds,
  model: Pick<SceneModel, 'rotationDeg' | 'scale' | 'units' | 'upAxis'>,
): { min: Vec3; max: Vec3 } {
  const m = sceneModelMatrix({ ...model, position: { x: 0, y: 0, z: 0 } }, 'beacon');
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const cx of [bounds.min[0], bounds.max[0]]) {
    for (const cy of [bounds.min[1], bounds.max[1]]) {
      for (const cz of [bounds.min[2], bounds.max[2]]) {
        for (let axis = 0; axis < 3; axis++) {
          const value =
            (m[axis] as number) * cx + (m[4 + axis] as number) * cy + (m[8 + axis] as number) * cz;
          min[axis] = Math.min(min[axis] as number, value);
          max[axis] = Math.max(max[axis] as number, value);
        }
      }
    }
  }
  return {
    min: { x: min[0] as number, y: min[1] as number, z: min[2] as number },
    max: { x: max[0] as number, y: max[1] as number, z: max[2] as number },
  };
}

/** How big the model is in the room, in meters: width (x), depth (y) and height (z). */
export function modelSizeMeters(
  bounds: ModelBounds,
  model: Pick<SceneModel, 'rotationDeg' | 'scale' | 'units' | 'upAxis'>,
): Vec3 {
  const { min, max } = beaconExtent(bounds, model);
  return { x: max.x - min.x, y: max.y - min.y, z: max.z - min.z };
}

/** The size looks like a unit mix-up: a room under 1 m or over 300 m across. */
export function sizeLooksWrong(size: Vec3): boolean {
  const largest = Math.max(size.x, size.y, size.z);
  return largest < 1 || largest > 300;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000 + 0;

/**
 * The position that sets the model's lowest point on the floor (z = 0) and its middle over the
 * middle of the stage (`x`/`y` is its centre; default centred, halfway to the back). Scale and rotation stay as they are.
 */
export function fitModelToStage(
  bounds: ModelBounds,
  model: Pick<SceneModel, 'rotationDeg' | 'scale' | 'units' | 'upAxis'>,
  stage: { widthM: number; depthM: number; x?: number; y?: number },
): Vec3 {
  const { min, max } = beaconExtent(bounds, model);
  return {
    x: round3((stage.x ?? 0) - (min.x + max.x) / 2),
    y: round3((stage.y ?? stage.depthM / 2) - (min.y + max.y) / 2),
    z: round3(0 - min.z),
  };
}

export const isSceneUnit = (value: string): value is SceneUnit =>
  (SCENE_UNITS as readonly string[]).includes(value);
