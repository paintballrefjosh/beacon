import { venueToThree } from './coords.js';
import type { Vec3Tuple } from './coords.js';

/** A camera as the orbit controls keep it, in three.js axes. */
export interface CameraState {
  position: Vec3Tuple;
  target: Vec3Tuple;
}

export const CAMERA_PRESETS = ['foh', 'top', 'stageLeft', 'stageRight'] as const;
export type CameraPreset = (typeof CAMERA_PRESETS)[number];

export const CAMERA_FOV_DEG = 45;

export interface StageSize {
  widthM: number;
  depthM: number;
}

/**
 * Distance at which a box `halfWidth` x `halfHeight` (as seen by the camera) fits the view,
 * with a little margin.
 */
export function fitDistance(
  halfWidth: number,
  halfHeight: number,
  fovDeg: number,
  aspect: number,
): number {
  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  const tanH = tanV * Math.max(0.2, aspect);
  return Math.max(halfWidth / tanH, halfHeight / tanV, 1) * 1.15;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  /** Half the diagonal (at least 0.5 m). */
  radius: number;
}

/** The box around some venue points, `null` for none. */
export function boundsOf(points: readonly { x: number; y: number; z: number }[]): Bounds | null {
  if (points.length === 0) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    min[0] = Math.min(min[0], p.x);
    max[0] = Math.max(max[0], p.x);
    min[1] = Math.min(min[1], p.y);
    max[1] = Math.max(max[1], p.y);
    min[2] = Math.min(min[2], p.z);
    max[2] = Math.max(max[2], p.z);
  }
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  const radius = Math.max(0.5, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { min, max, center, radius };
}

/** The corners of the stage deck (venue meters), floor level. */
export function stagePoints(stage: StageSize): { x: number; y: number; z: number }[] {
  const x = stage.widthM / 2;
  return [
    { x: -x, y: 0, z: 0 },
    { x, y: 0, z: 0 },
    { x: -x, y: stage.depthM, z: 0 },
    { x, y: stage.depthM, z: 0 },
  ];
}

/**
 * The camera of a preset, in three.js axes, framing `points` (venue meters: the stage corners
 * and the fixtures).
 *
 * - `foh`: front of house, in the audience a little above the stage, looking upstage;
 * - `top`: straight down with upstage at the top of the screen, like the 2D plan;
 * - `stageLeft` / `stageRight`: from the side, a little toward the audience. Stage left is
 *   audience-right (+x).
 */
export function presetCamera(
  preset: CameraPreset,
  points: readonly { x: number; y: number; z: number }[],
  aspect: number,
  fovDeg = CAMERA_FOV_DEG,
): CameraState {
  const bounds = boundsOf(points) ?? boundsOf(stagePoints({ widthM: 20, depthM: 12 }));
  if (!bounds) throw new Error('unreachable');
  const { min, max, center } = bounds;
  const width = max[0] - min[0];
  const depth = max[1] - min[1];
  const height = Math.max(max[2] - min[2], 1);
  const lookZ = Math.min(center[2], Math.max(1, height / 2));
  const look = venueToThree(center[0], center[1], lookZ);
  switch (preset) {
    case 'top': {
      const distance = fitDistance(width / 2 + 0.5, depth / 2 + 0.5, fovDeg, aspect);
      // A hair toward the audience keeps "up on screen" = upstage for the orbit controls.
      return {
        position: venueToThree(center[0], center[1] - 0.01, distance),
        target: venueToThree(center[0], center[1], 0),
      };
    }
    case 'stageLeft':
    case 'stageRight': {
      const side = preset === 'stageLeft' ? 1 : -1;
      const distance = fitDistance(depth / 2 + 2, height / 2 + 2, fovDeg, aspect) * 1.1;
      return {
        position: venueToThree(
          center[0] + side * distance,
          center[1] - depth * 0.12,
          lookZ + distance * 0.3,
        ),
        target: look,
      };
    }
    default: {
      const distance = fitDistance(
        width / 2 + 1,
        Math.max(height / 2, depth * 0.22) + 1,
        fovDeg,
        aspect,
      );
      return {
        position: venueToThree(center[0], min[1] - distance * 0.92, lookZ + distance * 0.4),
        target: look,
      };
    }
  }
}

/**
 * Keep the direction the camera looks in and move it along that line so the sphere (`center`,
 * `radius`, three.js axes) fits the view.
 */
export function frameSphere(
  current: CameraState,
  center: Vec3Tuple,
  radius: number,
  aspect: number,
  fovDeg = CAMERA_FOV_DEG,
): CameraState {
  let dx = current.position[0] - current.target[0];
  let dy = current.position[1] - current.target[1];
  let dz = current.position[2] - current.target[2];
  let length = Math.hypot(dx, dy, dz);
  if (length < 1e-6) {
    dx = 0;
    dy = 0.4;
    dz = 1;
    length = Math.hypot(dx, dy, dz);
  }
  const distance = fitDistance(radius, radius, fovDeg, aspect);
  const k = distance / length;
  return {
    position: [center[0] + dx * k, center[1] + dy * k, center[2] + dz * k],
    target: center,
  };
}

const isVec3 = (value: unknown): value is Vec3Tuple =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((n) => typeof n === 'number' && Number.isFinite(n));

/** A saved camera, or `null` when the value is not one. */
export function parseCameraState(value: unknown): CameraState | null {
  if (typeof value !== 'object' || value === null) return null;
  const { position, target } = value as { position?: unknown; target?: unknown };
  return isVec3(position) && isVec3(target) ? { position, target } : null;
}
