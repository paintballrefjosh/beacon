import {
  AmbientLight,
  Color,
  DirectionalLight,
  HemisphereLight,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import type { RoomObject } from '@beacon/core';
import type { Camera } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { FrameClock } from '../../frame-clock.js';
import type { FixtureLookStore } from '../../plan/look-store.js';
import { CAMERA_FOV_DEG, boundsOf, frameSphere, presetCamera, stagePoints } from '../camera.js';
import type { CameraPreset, CameraState } from '../camera.js';
import { venueToThree } from '../coords.js';
import type { VizFixture } from '../fixture-model.js';
import type { VizQuality } from '../prefs.js';
import { FixtureLayer } from './fixture-layer.js';
import type { AppliedFixture } from './fixture-layer.js';
import type { GoboLoader } from './gobo-textures.js';
import type { FrameInfo, SceneContext, SceneLayer } from './layer.js';
import { STAGE_COLORS, StageLayer } from './stage-layer.js';
import type { StageFloor, StagePlan, TextureSource } from './stage-layer.js';
import { RoomLayer } from './room-layer.js';
import { RoomObjectsLayer } from './room-objects-layer.js';
import type { ModelSource, RoomPlacement } from './room-layer.js';

/** The part of `WebGLRenderer` the scene uses; tests inject a fake. */
export interface RendererLike {
  readonly domElement: HTMLCanvasElement;
  setPixelRatio(ratio: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  setClearColor(color: Color | number, alpha?: number): void;
  render(scene: Scene, camera: Camera): void;
  dispose(): void;
  getContext?(): WebGLRenderingContext | WebGL2RenderingContext;
  readonly info?: { render: { calls: number; triangles: number } };
}

export interface VisualizerSceneOptions {
  renderer: RendererLike;
  clock: FrameClock;
  /** Texture loading for the floor image (default: the browser's `TextureLoader`). */
  loadTexture?: TextureSource;
  /** Loader of room model files (default: GLTFLoader). */
  loadModel?: ModelSource;
  /** Loader of gobo mask textures (default: rasterises the picture or draws a built-in one). */
  loadGobo?: GoboLoader;
  /** Disable the orbit controls (tests without a DOM canvas). */
  controls?: boolean;
}

/** The real renderer. Throws when the browser has no WebGL (the view shows a message). */
export function createWebGlRenderer(canvas: HTMLCanvasElement): RendererLike {
  return new WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
}

/** Device pixel ratio the quality setting asks for. */
export function pixelRatioFor(quality: VizQuality, deviceRatio: number): number {
  return quality === 'low' ? 1 : Math.min(2, Math.max(1, deviceRatio));
}

interface CameraTween {
  from: CameraState;
  to: CameraState;
  startedAt: number;
  durationMs: number;
}

const TWEEN_MS = 280;
/** While only an ambient animation runs (haze drift, a spinning gobo) draw at most this often. */
const AMBIENT_FRAME_MS = 50;
const easeInOut = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

/**
 * The 3D visualizer's scene host: it owns the renderer, camera, orbit controls and the frame
 * loop, and draws a list of {@link SceneLayer}s (stage, fixtures, and later room model, haze
 * and gobos). It renders **on demand**: a frame is drawn only when something changed, and the
 * loop keeps running only while a layer animates (fades, strobes, pan/tilt, FX), the camera
 * moves, or the pointer drags. Hidden panels render nothing.
 */
/** The smallest area (m) the automatic camera frames. */
const MIN_FRAME_M = 8;

export class VisualizerScene {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(CAMERA_FOV_DEG, 1, 0.1, 600);
  readonly stage: StageLayer;
  readonly room: RoomLayer;
  readonly roomObjects: RoomObjectsLayer;
  readonly fixtures: FixtureLayer;
  readonly #renderer: RendererLike;
  readonly #clock: FrameClock;
  readonly #controls: OrbitControls | null;
  readonly #layers: SceneLayer[] = [];
  readonly #context: SceneContext;
  readonly #cameraListeners = new Set<(state: CameraState) => void>();
  #handle: number | null = null;
  #dirty = true;
  #visible = true;
  #last = 0;
  #lastDraw = 0;
  #startedAt: number;
  #width = 0;
  #height = 0;
  #deviceRatio = 1;
  #quality: VizQuality = 'high';
  #tween: CameraTween | null = null;
  /** The preset the camera follows until the user moves it (re-applied when the view resizes). */
  #autoPreset: CameraPreset | null = 'foh';
  #framedAspect = 0;
  #disposed = false;
  /** Frames drawn (tests and diagnostics). */
  frames = 0;

  constructor(options: VisualizerSceneOptions) {
    this.#renderer = options.renderer;
    this.#clock = options.clock;
    this.#startedAt = this.#clock.now();
    this.scene.background = new Color(STAGE_COLORS.background);
    this.#renderer.setClearColor(STAGE_COLORS.background, 1);

    this.scene.add(new AmbientLight(0x8090a8, 0.9));
    const hemisphere = new HemisphereLight(0x7088a8, 0x101216, 0.7);
    const key = new DirectionalLight(0xc8d4e4, 0.9);
    key.position.set(-4, 12, 8);
    this.scene.add(hemisphere, key);

    this.#context = {
      scene: this.scene,
      camera: this.camera,
      requestRender: () => this.requestRender(),
    };
    this.stage = new StageLayer(options.loadTexture);
    this.room = new RoomLayer(options.loadModel);
    this.roomObjects = new RoomObjectsLayer();
    this.fixtures = new FixtureLayer(options.loadGobo ? { loadGobo: options.loadGobo } : {});
    this.addLayer(this.stage);
    this.addLayer(this.room);
    this.addLayer(this.roomObjects);
    this.addLayer(this.fixtures);

    if (options.controls !== false) {
      const controls = new OrbitControls(this.camera, this.#renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.12;
      controls.screenSpacePanning = true;
      controls.minDistance = 1.5;
      controls.maxDistance = 250;
      // Keep the camera above the floor.
      controls.maxPolarAngle = Math.PI / 2 - 0.02;
      controls.rotateSpeed = 0.7;
      controls.addEventListener('change', () => {
        this.requestRender();
      });
      controls.addEventListener('start', () => {
        this.#autoPreset = null;
        this.#tween = null;
      });
      controls.addEventListener('end', () => this.#emitCamera());
      this.#controls = controls;
    } else {
      this.#controls = null;
    }
    this.camera.position.set(...venueToThree(0, -14, 5));
    this.#controls?.target.set(...venueToThree(0, 6, 1));
    this.camera.lookAt(...venueToThree(0, 6, 1));
  }

  // ---- layers ----------------------------------------------------------------------------

  /** Add a layer (room model, haze, gobos...). Layers draw in the order they were added. */
  addLayer(layer: SceneLayer): void {
    this.#layers.push(layer);
    layer.attach(this.#context);
    layer.setQuality?.(this.#quality);
    this.requestRender();
  }

  removeLayer(id: string): void {
    const index = this.#layers.findIndex((layer) => layer.id === id);
    if (index < 0) return;
    const [layer] = this.#layers.splice(index, 1);
    layer?.dispose();
    this.requestRender();
  }

  // ---- configuration ---------------------------------------------------------------------

  setPlan(plan: StagePlan, backgroundUrl: string | null): void {
    this.stage.setPlan(plan, backgroundUrl);
    this.#syncExtent();
    this.#reframe();
  }

  /** The venue's floor and room model (`GET /venue/scene`); no model clears it. */
  setVenueScene(
    scene: { model?: RoomPlacement | undefined; floor: StageFloor },
    modelUrl: (modelId: string) => string,
  ): void {
    this.stage.setFloor(scene.floor);
    this.roomObjects.setFloor(scene.floor);
    this.room.setModel(scene.model ?? null, scene.model ? modelUrl(scene.model.modelId) : null);
  }

  /** Haze strength 0..1 (0 = clear air), see `hazeLevel`. */
  setHaze(level: number): void {
    this.fixtures.setHaze(level);
  }

  /** The venue's room objects (set pieces): risers, trusses, people, furniture. */
  setRoomObjects(objects: readonly RoomObject[]): void {
    this.roomObjects.setObjects(objects);
    this.#syncExtent();
    this.#reframe();
  }

  setFixtures(list: readonly VizFixture[]): void {
    this.fixtures.setFixtures(list);
    this.#syncExtent();
    this.#reframe();
  }

  /** Until the user moves the camera it keeps framing the stage and the rig. */
  #reframe(force = false): void {
    if (this.#autoPreset === null || this.#width === 0) return;
    if (
      !force &&
      Math.abs(this.camera.aspect - this.#framedAspect) < 1e-6 &&
      this.#rigKey === this.#framedKey
    ) {
      return;
    }
    this.#framedAspect = this.camera.aspect;
    this.#framedKey = this.#rigKey;
    this.#tween = null;
    this.#placeCamera(presetCamera(this.#autoPreset, this.#rigPoints(), this.camera.aspect));
    this.requestRender();
  }

  #framedKey = '';
  get #rigKey(): string {
    return this.#rigPoints()
      .map((p) => `${p.x},${p.y},${p.z}`)
      .join(';');
  }

  /**
   * What the camera frames: the room objects and the fixtures, or the plan's default view area
   * when the venue has neither.
   */
  #rigPoints(): { x: number; y: number; z: number }[] {
    const points = [...this.fixtures.positions(), ...this.roomObjects.positions()];
    if (points.length === 0) return stagePoints(this.stage.size);
    // A lone fixture or a tiny set piece is not a view: keep at least a small room in frame.
    const box = boundsOf(points);
    if (box && Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1]) < MIN_FRAME_M) {
      const reach = MIN_FRAME_M / 2;
      points.push(
        { x: box.center[0] - reach, y: box.center[1] - reach, z: 0 },
        { x: box.center[0] + reach, y: box.center[1] + reach, z: 0 },
      );
    }
    return points;
  }

  /** The grid covers the area the room objects and fixtures occupy, plus the origin. */
  #syncExtent(): void {
    const points = [...this.fixtures.positions(), ...this.roomObjects.positions()];
    if (points.length === 0) {
      this.stage.setExtent(null);
      return;
    }
    const xs = [0, ...points.map((p) => p.x)];
    const ys = [0, ...points.map((p) => p.y)];
    // Whole meters, so a fixture dragged about does not rebuild the grid on every frame.
    this.stage.setExtent({
      minX: Math.floor(Math.min(...xs)) - 1,
      maxX: Math.ceil(Math.max(...xs)) + 1,
      minY: Math.floor(Math.min(...ys)) - 1,
      maxY: Math.ceil(Math.max(...ys)) + 1,
    });
  }

  bindStore(store: FixtureLookStore | null): void {
    this.fixtures.bindStore(store);
  }

  setQuality(quality: VizQuality): void {
    this.#quality = quality;
    for (const layer of this.#layers) layer.setQuality?.(quality);
    this.#renderer.setPixelRatio(pixelRatioFor(quality, this.#deviceRatio));
    this.#applySize();
    this.requestRender();
  }

  /** Size in CSS pixels. A zero size pauses rendering. */
  setSize(width: number, height: number, deviceRatio: number): void {
    this.#deviceRatio = deviceRatio;
    this.#width = Math.max(0, Math.floor(width));
    this.#height = Math.max(0, Math.floor(height));
    this.#renderer.setPixelRatio(pixelRatioFor(this.#quality, deviceRatio));
    this.#applySize();
    this.requestRender();
  }

  #applySize(): void {
    if (this.#width === 0 || this.#height === 0) return;
    this.#renderer.setSize(this.#width, this.#height, false);
    this.camera.aspect = this.#width / this.#height;
    this.camera.updateProjectionMatrix();
    this.#reframe();
  }

  get aspect(): number {
    return this.camera.aspect;
  }

  setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    if (visible) this.requestRender();
    else this.#cancel();
  }

  // ---- camera ----------------------------------------------------------------------------

  getCamera(): CameraState {
    const target = this.#controls?.target ?? new Vector3();
    return {
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      target: [target.x, target.y, target.z],
    };
  }

  setCamera(state: CameraState, animate = false): void {
    this.#autoPreset = null;
    if (!animate) {
      this.#tween = null;
      this.#placeCamera(state);
      this.requestRender();
      return;
    }
    this.#tween = {
      from: this.getCamera(),
      to: state,
      startedAt: this.#clock.now(),
      durationMs: TWEEN_MS,
    };
    this.requestRender();
  }

  #placeCamera(state: CameraState): void {
    this.camera.position.set(...state.position);
    this.#controls?.target.set(...state.target);
    this.camera.lookAt(...state.target);
    this.#controls?.update();
  }

  setPreset(preset: CameraPreset, animate = true): void {
    this.setCamera(presetCamera(preset, this.#rigPoints(), this.aspect || 1.6), animate);
    // The camera keeps following the preset (resizes, new fixtures) until the user orbits.
    this.#autoPreset = preset;
    this.#framedAspect = this.camera.aspect;
    this.#framedKey = this.#rigKey;
    if (animate) this.#emitCameraLater();
  }

  /** Move the camera along its line of sight so every fixture fits. */
  frameRig(): void {
    const bounds = boundsOf(this.fixtures.positions());
    if (!bounds) {
      this.setPreset('foh');
      return;
    }
    const center = venueToThree(...bounds.center);
    this.setCamera(
      frameSphere(this.getCamera(), center, bounds.radius + 1, this.aspect || 1.6),
      true,
    );
    this.#emitCameraLater();
  }

  onCameraChange(listener: (state: CameraState) => void): () => void {
    this.#cameraListeners.add(listener);
    return () => this.#cameraListeners.delete(listener);
  }

  #emitCamera(): void {
    const state = this.getCamera();
    for (const listener of this.#cameraListeners) listener(state);
  }

  #emitCameraLater(): void {
    // After the tween the camera is where the preset says; report the destination.
    const to = this.#tween?.to;
    if (to) for (const listener of this.#cameraListeners) listener(to);
  }

  // ---- picking ---------------------------------------------------------------------------

  /** The fixture under a client point of the canvas (nearest to its centre), or `null`. */
  pick(clientX: number, clientY: number): string | null {
    const rect = this.#renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const v = new Vector3();
    this.camera.updateMatrixWorld();
    return this.fixtures.pick(
      (x, y, z) => {
        v.set(x, y, z).project(this.camera);
        if (v.z > 1 || v.z < -1) return null;
        return { x: (v.x * 0.5 + 0.5) * rect.width, y: (-v.y * 0.5 + 0.5) * rect.height, z: v.z };
      },
      px,
      py,
      24,
    );
  }

  /** Client-space position of a fixture on screen (debug and e2e clicks), `null` when behind. */
  screenPosition(number: number): { x: number; y: number } | null {
    const at = this.fixtures.worldPosition(number);
    if (!at) return null;
    const rect = this.#renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    const v = new Vector3(...at).project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return {
      x: rect.left + (v.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-v.y * 0.5 + 0.5) * rect.height,
    };
  }

  // ---- loop ------------------------------------------------------------------------------

  requestRender(): void {
    this.#dirty = true;
    if (this.#handle === null && this.#visible && !this.#disposed) {
      this.#handle = this.#clock.request(this.#tick);
    }
  }

  #cancel(): void {
    if (this.#handle !== null) this.#clock.cancel(this.#handle);
    this.#handle = null;
  }

  readonly #tick = (now: number): void => {
    this.#handle = null;
    this.renderFrame(now);
  };

  /**
   * Advance and draw one frame at `now` (ms); schedules the next one only while something
   * moves. Public so tests can step it without a clock.
   */
  renderFrame(now: number): void {
    if (this.#disposed || !this.#visible) return;
    const dt = this.#last === 0 ? 1 / 60 : Math.min(0.1, Math.max(0, (now - this.#last) / 1000));
    this.#last = now;
    const frame: FrameInfo = { now, dt, timeSec: (now - this.#startedAt) / 1000 };

    let animating = false;
    if (this.#tween) {
      const { from, to, startedAt, durationMs } = this.#tween;
      const t = Math.min(1, (now - startedAt) / durationMs);
      const k = easeInOut(t);
      this.#placeCamera({
        position: [
          from.position[0] + (to.position[0] - from.position[0]) * k,
          from.position[1] + (to.position[1] - from.position[1]) * k,
          from.position[2] + (to.position[2] - from.position[2]) * k,
        ],
        target: [
          from.target[0] + (to.target[0] - from.target[0]) * k,
          from.target[1] + (to.target[1] - from.target[1]) * k,
          from.target[2] + (to.target[2] - from.target[2]) * k,
        ],
      });
      this.#dirty = true;
      if (t >= 1) {
        this.#tween = null;
        this.#emitCamera();
      } else animating = true;
    }
    if (this.#controls?.update(dt)) {
      this.#dirty = true;
      animating = true;
    }
    let ambient = false;
    for (const layer of this.#layers) {
      if (layer.update?.(frame)) animating = true;
      if (layer.ambient?.()) ambient = true;
    }

    if (this.#dirty || animating || (ambient && now - this.#lastDraw >= AMBIENT_FRAME_MS)) {
      this.#dirty = false;
      this.#lastDraw = now;
      this.#draw();
    }
    if ((animating || ambient) && this.#handle === null) {
      this.#handle = this.#clock.request(this.#tick);
    }
  }

  #draw(): void {
    if (this.#width === 0 || this.#height === 0) return;
    this.#renderer.render(this.scene, this.camera);
    this.frames++;
  }

  /** Draw right now (debug and e2e): synchronous, whatever the loop is doing. */
  renderNow(): void {
    this.camera.updateMatrixWorld();
    this.#dirty = false;
    this.#draw();
  }

  get animating(): boolean {
    return this.#handle !== null;
  }

  // ---- debug -----------------------------------------------------------------------------

  applied(): AppliedFixture[] {
    return this.fixtures.applied();
  }

  /**
   * Render now and read the pixel under the floor spot of fixture `number`: `[r, g, b, a]`
   * 0..255 averaged over 3x3 device pixels, or `null` without a spot or a readable context.
   */
  sampleFloorSpot(number: number): [number, number, number, number] | null {
    const center = this.fixtures.spotCenter(number);
    const gl = this.#renderer.getContext?.();
    if (!center || !gl || this.#width === 0) return null;
    this.renderNow();
    const v = new Vector3(...center).project(this.camera);
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    const x = Math.round((v.x * 0.5 + 0.5) * w);
    const y = Math.round((v.y * 0.5 + 0.5) * h);
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return null;
    const buffer = new Uint8Array(4 * 9);
    gl.readPixels(x - 1, y - 1, 3, 3, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
    const sum = [0, 0, 0, 0];
    for (let i = 0; i < 9; i++)
      for (let c = 0; c < 4; c++) sum[c] = (sum[c] as number) + (buffer[i * 4 + c] as number);
    return sum.map((s) => Math.round(s / 9)) as [number, number, number, number];
  }

  /** Draw calls and triangles of the last frame (performance diagnostics). */
  stats(): { calls: number; triangles: number; frames: number } {
    return {
      calls: this.#renderer.info?.render.calls ?? 0,
      triangles: this.#renderer.info?.render.triangles ?? 0,
      frames: this.frames,
    };
  }

  // ---- teardown --------------------------------------------------------------------------

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancel();
    this.#controls?.dispose();
    for (const layer of this.#layers.splice(0)) layer.dispose();
    this.#cameraListeners.clear();
    this.scene.clear();
    this.#renderer.dispose();
  }
}
