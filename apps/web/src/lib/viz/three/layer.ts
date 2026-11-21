import type { PerspectiveCamera, Scene } from 'three';
import type { VizQuality } from '../prefs.js';

/** What a layer may use of the scene host. */
export interface SceneContext {
  scene: Scene;
  camera: PerspectiveCamera;
  /** Ask for one more frame (a layer changed something outside `update`). */
  requestRender(): void;
}

export interface FrameInfo {
  /** Wall-clock milliseconds of the frame. */
  now: number;
  /** Seconds since the previous frame (clamped). */
  dt: number;
  /** Seconds since the scene started (strobes, haze drift). */
  timeSec: number;
}

/**
 * One self-contained piece of the 3D scene. The scene host owns the renderer, camera, loop and
 * controls; everything that appears in the world is a layer: the stage (floor, grid, edge),
 * the fixture rig (bodies, beams, spots) and, next, a room model (glTF/MVR), haze and gobo
 * projection. A layer adds its objects in {@link attach}, animates in {@link update}, and
 * releases every GPU resource in {@link dispose}.
 */
export interface SceneLayer {
  readonly id: string;
  attach(context: SceneContext): void;
  /** Called once per rendered frame. Return `true` while the layer still animates. */
  update?(frame: FrameInfo): boolean;
  /**
   * `true` while the layer has an ambient animation (haze drift, a spinning gobo) that a slow
   * frame rate shows just as well: the host then draws about 20 frames a second instead of one
   * per display frame. Only read when `update` did not ask for full rate.
   */
  ambient?(): boolean;
  setQuality?(quality: VizQuality): void;
  dispose(): void;
}
