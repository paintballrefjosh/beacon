import { sceneModelMatrix } from '@beacon/core';
import type { SceneModel } from '@beacon/core';
import { Box3, Group, Mesh, Texture } from 'three';
import type { Object3D, BufferGeometry, Material } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { SceneContext, SceneLayer } from './layer.js';

/** Loads a glTF/GLB file by URL and returns its scene graph. */
export type ModelSource = (url: string) => Promise<Object3D>;

const defaultModelSource: ModelSource = (url) =>
  new GLTFLoader().loadAsync(url).then((gltf) => gltf.scene);

/** The loaded model's box in the file's own coordinates (its units, its up axis). */
export interface RoomBounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** What the layer needs of the venue's room model: its placement and which file it is. */
export type RoomPlacement = Pick<
  SceneModel,
  'modelId' | 'position' | 'rotationDeg' | 'scale' | 'units' | 'upAxis' | 'visible'
>;

/**
 * The room model (glTF/GLB) of the venue, placed with core's `sceneModelMatrix(model, 'gltf')`:
 * the scene is y-up with Beacon points mapped by `beaconToGltf`, so the matrix applies as it is.
 * Beams are additive and test depth, so walls and trusses in the model occlude them. Every
 * geometry, material and texture of the loaded file is disposed with the layer or when the
 * model is replaced.
 */
export class RoomLayer implements SceneLayer {
  readonly id = 'room';
  readonly #group = new Group();
  readonly #loadModel: ModelSource;
  #context: SceneContext | null = null;
  #modelId: string | null = null;
  #token = 0;
  #disposed = false;
  #onError: ((error: unknown) => void) | null = null;
  #onBounds: ((bounds: RoomBounds | null) => void) | null = null;
  #bounds: RoomBounds | null = null;

  constructor(loadModel: ModelSource = defaultModelSource) {
    this.#loadModel = loadModel;
    this.#group.name = 'room-model';
    this.#group.matrixAutoUpdate = false;
  }

  attach(context: SceneContext): void {
    this.#context = context;
    context.scene.add(this.#group);
  }

  /** Called when the model cannot be loaded (the scene stays without it). */
  onError(listener: ((error: unknown) => void) | null): void {
    this.#onError = listener;
  }

  /**
   * Called with the loaded model's bounding box (file coordinates) once it is in the scene, and
   * with `null` when the model is cleared or while another one loads.
   */
  onBounds(listener: ((bounds: RoomBounds | null) => void) | null): void {
    this.#onBounds = listener;
  }

  /** The loaded model's bounding box (file coordinates), `null` while none is shown. */
  get bounds(): RoomBounds | null {
    return this.#bounds;
  }

  #setBounds(bounds: RoomBounds | null): void {
    this.#bounds = bounds;
    this.#onBounds?.(bounds);
  }

  /** The loaded (or loading) model's id, `null` while none is shown. */
  get loaded(): string | null {
    return this.#modelId;
  }

  /**
   * Show `model` (downloaded from `url`), or no model for `null`. A change of placement only
   * moves the loaded file; a different `modelId` loads it again.
   */
  setModel(model: RoomPlacement | null, url: string | null): void {
    if (this.#disposed) return;
    if (!model || !url) {
      this.#token++;
      this.#clear();
      this.#modelId = null;
      this.#setBounds(null);
      this.#context?.requestRender();
      return;
    }
    this.#group.visible = model.visible;
    this.#group.matrix.fromArray(sceneModelMatrix(model, 'gltf'));
    this.#group.matrixWorldNeedsUpdate = true;
    if (model.modelId === this.#modelId) {
      this.#context?.requestRender();
      return;
    }
    this.#modelId = model.modelId;
    const token = ++this.#token;
    this.#clear();
    this.#setBounds(null);
    this.#loadModel(url).then(
      (object) => {
        if (this.#disposed || token !== this.#token) {
          disposeObject(object);
          return;
        }
        // Measured before the placement applies: the box is in the file's own coordinates.
        object.updateMatrixWorld(true);
        const box = new Box3().setFromObject(object);
        this.#group.add(object);
        this.#setBounds(
          box.isEmpty()
            ? null
            : {
                min: box.min.toArray(),
                max: box.max.toArray(),
              },
        );
        this.#context?.requestRender();
      },
      (error: unknown) => {
        if (this.#disposed || token !== this.#token) return;
        this.#modelId = null;
        this.#onError?.(error);
      },
    );
  }

  #clear(): void {
    for (const child of [...this.#group.children]) {
      this.#group.remove(child);
      disposeObject(child);
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#token++;
    this.#onBounds = null;
    this.#clear();
    this.#group.removeFromParent();
    this.#context = null;
  }
}

/** Dispose every geometry, material and texture under `root`. */
export function disposeObject(root: Object3D): void {
  root.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    (node.geometry as BufferGeometry).dispose();
    const materials = (
      Array.isArray(node.material) ? node.material : [node.material]
    ) as Material[];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof Texture) value.dispose();
      }
      material.dispose();
    }
  });
}
