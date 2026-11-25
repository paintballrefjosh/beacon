import type { PlanBackground } from '@beacon/core';
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace,
  TextureLoader,
} from 'three';
import type { Texture } from 'three';
import { venueToThree } from '../coords.js';
import type { SceneContext, SceneLayer } from './layer.js';
import { ResourceBag } from './resources.js';

export interface StagePlan {
  widthM: number;
  depthM: number;
  gridM: number;
  background?: PlanBackground | undefined;
}

/** The floor under the room (`venueSceneSchema.floor`); the stage objects use it too. */
export interface StageFloor {
  visible: boolean;
  /** `#rrggbb` deck color; unset keeps the default dark deck. */
  color?: string | undefined;
}

export type TextureSource = (url: string) => Promise<Texture>;

const defaultTextureSource: TextureSource = (url) =>
  new TextureLoader().loadAsync(url).then((texture) => {
    texture.colorSpace = SRGBColorSpace;
    return texture;
  });

/** Dark stage palette: the scene stays dark in every UI theme so the beams read. */
export const STAGE_COLORS = {
  background: 0x05070a,
  house: 0x05070a,
  stage: 0x10141a,
  grid: 0x1b232c,
  gridMajor: 0x2a3541,
  edge: 0x3d4a58,
  downstageEdge: 0xb07a2a,
} as const;

const MAX_GRID_LINES = 160;

/** A rectangle on the floor, venue meters. */
export interface FloorExtent {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * The floor: a large dark house floor, a grid at the plan's grid size over the area the room
 * and the fixtures occupy, an axes hint at the origin and the 2D plan's background image as a
 * floor texture (placed, scaled and rotated like the plan draws it). The stage deck and the
 * UPSTAGE / AUDIENCE captions are room objects now (`RoomObjectsLayer`).
 */
export class StageLayer implements SceneLayer {
  readonly id = 'stage';
  readonly #resources = new ResourceBag();
  readonly #group = new Group();
  readonly #loadTexture: TextureSource;
  #context: SceneContext | null = null;
  #plan: StagePlan | null = null;
  #extent: FloorExtent | null = null;
  #floor: StageFloor = { visible: true };
  #backgroundKey = '';
  #disposed = false;
  readonly #content = new Group();
  #backgroundGroup = new Group();

  constructor(loadTexture: TextureSource = defaultTextureSource) {
    this.#loadTexture = loadTexture;
    this.#group.name = 'stage';
    this.#group.add(this.#content, this.#backgroundGroup);
  }

  attach(context: SceneContext): void {
    this.#context = context;
    context.scene.add(this.#group);
    this.#rebuild();
  }

  /** The plan's default view area (used when the venue has neither room objects nor fixtures). */
  get size(): { widthM: number; depthM: number } {
    return { widthM: this.#plan?.widthM ?? 20, depthM: this.#plan?.depthM ?? 12 };
  }

  /** The area the grid covers; `null` uses the plan's default view area. */
  setExtent(extent: FloorExtent | null): void {
    const same =
      extent === this.#extent ||
      (extent !== null &&
        this.#extent !== null &&
        extent.minX === this.#extent.minX &&
        extent.maxX === this.#extent.maxX &&
        extent.minY === this.#extent.minY &&
        extent.maxY === this.#extent.maxY);
    if (same) return;
    this.#extent = extent;
    this.#rebuild();
  }

  /** Show or hide the house floor. */
  setFloor(floor: StageFloor): void {
    if (floor.visible === this.#floor.visible && floor.color === this.#floor.color) return;
    this.#floor = { visible: floor.visible, color: floor.color };
    this.#rebuild();
  }

  setPlan(plan: StagePlan, backgroundUrl: string | null): void {
    const prev = this.#plan;
    this.#plan = plan;
    const structural =
      !prev ||
      (this.#extent === null && (prev.widthM !== plan.widthM || prev.depthM !== plan.depthM)) ||
      prev.gridM !== plan.gridM;
    if (structural) this.#rebuild();
    this.#setBackground(plan.background, backgroundUrl);
  }

  /** Tracked GPU resources alive (diagnostics, leak tests). */
  get resourceCount(): number {
    return this.#resources.size;
  }

  /** Discard and rebuild the static stage geometry. */
  #rebuild(): void {
    if (!this.#plan) return;
    this.#clear(this.#content);
    const { gridM } = this.#plan;
    const extent = this.#extent ?? {
      minX: -this.#plan.widthM / 2,
      maxX: this.#plan.widthM / 2,
      minY: 0,
      maxY: this.#plan.depthM,
    };
    const span = Math.max(extent.maxX - extent.minX, extent.maxY - extent.minY, 1);
    const content = this.#content;
    const res = this.#resources;

    // The house floor (the stage deck is a room object).
    const house = res.track(new PlaneGeometry(span * 6 + 60, span * 6 + 60));
    house.rotateX(-Math.PI / 2);
    const houseMesh = new Mesh(
      house,
      res.track(new MeshBasicMaterial({ color: STAGE_COLORS.house })),
    );
    houseMesh.position.y = -0.01;
    houseMesh.name = 'house-floor';
    if (this.#floor.visible) content.add(houseMesh);

    // Grid over the occupied area, on whole steps so a line always passes through the origin
    // (a coarser step when the plan grid is very fine).
    let step = gridM;
    while (span / step > MAX_GRID_LINES) step *= 2;
    const i0 = Math.floor(extent.minX / step - 1e-9);
    const i1 = Math.ceil(extent.maxX / step + 1e-9);
    const j0 = Math.floor(extent.minY / step - 1e-9);
    const j1 = Math.ceil(extent.maxY / step + 1e-9);
    const minor: number[] = [];
    const major: number[] = [];
    const push = (target: number[], x0: number, y0: number, x1: number, y1: number) => {
      const a = venueToThree(x0, y0, 0.004);
      const b = venueToThree(x1, y1, 0.004);
      target.push(...a, ...b);
    };
    for (let i = i0; i <= i1; i++) {
      push(i % 5 === 0 ? major : minor, i * step, j0 * step, i * step, j1 * step);
    }
    for (let j = j0; j <= j1; j++) {
      push(j % 5 === 0 ? major : minor, i0 * step, j * step, i1 * step, j * step);
    }
    content.add(this.#lines(minor, STAGE_COLORS.grid), this.#lines(major, STAGE_COLORS.gridMajor));

    // Axes hint at the origin: x red, upstage (y) green, up (z) blue.
    content.add(this.#axes());

    this.#context?.requestRender();
  }

  #lines(points: number[], color: number): LineSegments {
    const geometry = this.#resources.track(new BufferGeometry());
    geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
    return new LineSegments(
      geometry,
      this.#resources.track(new LineBasicMaterial({ color, depthWrite: false })),
    );
  }

  #axes(): LineSegments {
    const res = this.#resources;
    const length = 1.2;
    const points = [
      ...venueToThree(0, 0, 0.01),
      ...venueToThree(length, 0, 0.01),
      ...venueToThree(0, 0, 0.01),
      ...venueToThree(0, length, 0.01),
      ...venueToThree(0, 0, 0.01),
      ...venueToThree(0, 0, length),
    ];
    const colors = [
      1, 0.35, 0.35, 1, 0.35, 0.35, 0.35, 1, 0.45, 0.35, 1, 0.45, 0.4, 0.6, 1, 0.4, 0.6, 1,
    ];
    const geometry = res.track(new BufferGeometry());
    geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
    return new LineSegments(geometry, res.track(new LineBasicMaterial({ vertexColors: true })));
  }

  /** The plan's background image as a floor texture, placed like the plan draws it. */
  #setBackground(background: PlanBackground | undefined, url: string | null): void {
    const key = background && url ? `${url}|${background.imageId}` : '';
    if (key === this.#backgroundKey && key !== '') {
      this.#placeBackground(background);
      return;
    }
    this.#backgroundKey = key;
    this.#clear(this.#backgroundGroup);
    if (!background || !url) {
      this.#context?.requestRender();
      return;
    }
    void this.#loadTexture(url).then(
      (texture) => {
        if (this.#disposed || this.#backgroundKey !== key) {
          texture.dispose();
          return;
        }
        const res = this.#resources;
        res.track(texture);
        const geometry = res.track(new PlaneGeometry(1, 1));
        geometry.rotateX(-Math.PI / 2);
        const material = res.track(
          new MeshBasicMaterial({
            map: texture,
            transparent: true,
            depthWrite: false,
            side: DoubleSide,
            opacity: 1,
          }),
        );
        const mesh = new Mesh(geometry, material);
        mesh.name = 'plan-background';
        this.#backgroundGroup.add(mesh);
        this.#placeBackground(this.#plan?.background);
        this.#context?.requestRender();
      },
      () => undefined,
    );
  }

  #placeBackground(background: PlanBackground | undefined): void {
    const mesh = this.#backgroundGroup.children[0];
    if (!mesh || !background) return;
    mesh.position.set(...venueToThree(background.x, background.y, 0.006));
    // The plan rotates the image counter-clockwise seen from above: +y rotation in three.js.
    mesh.rotation.set(0, (background.rotationDeg * Math.PI) / 180, 0);
    mesh.scale.set(background.widthM, 1, background.heightM);
    const material = (mesh as Mesh).material as MeshBasicMaterial;
    material.opacity = Math.max(0.35, background.opacity);
    this.#context?.requestRender();
  }

  #clear(group: Group): void {
    for (const child of [...group.children]) {
      group.remove(child);
      const mesh = child as Mesh;
      const geometry = mesh.geometry as BufferGeometry | undefined;
      if (geometry) this.#resources.release(geometry);
      const material = mesh.material as MeshBasicMaterial | LineBasicMaterial | undefined;
      if (material) {
        const map = (material as MeshBasicMaterial).map;
        if (map) this.#resources.release(map);
        this.#resources.release(material);
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#group.removeFromParent();
    this.#resources.dispose();
    this.#context = null;
  }
}
