import type { PlanBackground } from '@beacon/core';
import {
  BoxGeometry,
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
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { venueToThree } from '../coords.js';
import type { SceneContext, SceneLayer } from './layer.js';
import { ResourceBag, createTextTexture } from './resources.js';

export interface StagePlan {
  widthM: number;
  depthM: number;
  gridM: number;
  background?: PlanBackground | undefined;
}

export interface StageLabels {
  upstage: string;
  audience: string;
}

/** The floor drawn under the stage (`venueSceneSchema.floor`). */
export interface StageFloor {
  visible: boolean;
  /** `#rrggbb` deck colour; unset keeps the default dark deck. */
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

/**
 * The floor: a large dark house floor, the stage deck, a grid at the plan's grid size, the
 * stage edge (the downstage / audience edge in amber), flat UPSTAGE and AUDIENCE labels, an
 * axes hint at the origin and the 2D plan's background image as a floor texture (placed,
 * scaled and rotated like the plan draws it).
 */
export class StageLayer implements SceneLayer {
  readonly id = 'stage';
  readonly #resources = new ResourceBag();
  readonly #group = new Group();
  readonly #loadTexture: TextureSource;
  #context: SceneContext | null = null;
  #plan: StagePlan | null = null;
  #labels: StageLabels = { upstage: '', audience: '' };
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

  get size(): { widthM: number; depthM: number } {
    return { widthM: this.#plan?.widthM ?? 20, depthM: this.#plan?.depthM ?? 12 };
  }

  /** Show or hide the house floor and deck, and recolour the deck. */
  setFloor(floor: StageFloor): void {
    if (floor.visible === this.#floor.visible && floor.color === this.#floor.color) return;
    this.#floor = { visible: floor.visible, color: floor.color };
    this.#rebuild();
  }

  setLabels(labels: StageLabels): void {
    if (labels.upstage === this.#labels.upstage && labels.audience === this.#labels.audience)
      return;
    this.#labels = labels;
    this.#rebuild();
  }

  setPlan(plan: StagePlan, backgroundUrl: string | null): void {
    const prev = this.#plan;
    this.#plan = plan;
    const structural =
      !prev ||
      prev.widthM !== plan.widthM ||
      prev.depthM !== plan.depthM ||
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
    const { widthM, depthM, gridM } = this.#plan;
    const span = Math.max(widthM, depthM);
    const content = this.#content;
    const res = this.#resources;

    // Floors.
    const house = res.track(new PlaneGeometry(span * 6, span * 6));
    house.rotateX(-Math.PI / 2);
    const floor = this.#floor;
    const houseMesh = new Mesh(
      house,
      res.track(new MeshBasicMaterial({ color: STAGE_COLORS.house })),
    );
    houseMesh.position.y = -0.01;
    houseMesh.name = 'house-floor';
    const deck = res.track(new PlaneGeometry(widthM, depthM));
    deck.rotateX(-Math.PI / 2);
    const deckMesh = new Mesh(
      deck,
      res.track(new MeshBasicMaterial({ color: floor.color ?? STAGE_COLORS.stage })),
    );
    deckMesh.position.set(...venueToThree(0, depthM / 2, 0.0));
    deckMesh.name = 'stage-deck';
    if (floor.visible) content.add(houseMesh, deckMesh);

    // Grid over the deck (a coarser step when the plan grid is very fine).
    let step = gridM;
    while (Math.max(widthM, depthM) / step > MAX_GRID_LINES) step *= 2;
    const minor: number[] = [];
    const major: number[] = [];
    const push = (target: number[], x0: number, y0: number, x1: number, y1: number) => {
      const a = venueToThree(x0, y0, 0.004);
      const b = venueToThree(x1, y1, 0.004);
      target.push(...a, ...b);
    };
    const half = widthM / 2;
    for (let i = 0; i * step <= half + 1e-6; i++) {
      const x = i * step;
      const target = i % 5 === 0 ? major : minor;
      push(target, x, 0, x, depthM);
      if (i > 0) push(target, -x, 0, -x, depthM);
    }
    for (let j = 0; j * step <= depthM + 1e-6; j++) {
      push(j % 5 === 0 ? major : minor, -half, j * step, half, j * step);
    }
    content.add(this.#lines(minor, STAGE_COLORS.grid), this.#lines(major, STAGE_COLORS.gridMajor));

    // Edge: thin slabs around the deck; the downstage edge is amber.
    const slab = (w: number, d: number, x: number, y: number) => {
      const box = new BoxGeometry(w, 0.06, d);
      box.translate(...venueToThree(x, y, 0.03));
      return box;
    };
    const t = 0.08;
    const side = res.track(
      mergeGeometries([
        slab(widthM + t, t, 0, depthM + t / 2),
        slab(t, depthM, -half - t / 2, depthM / 2),
        slab(t, depthM, half + t / 2, depthM / 2),
      ]),
    );
    content.add(new Mesh(side, res.track(new MeshBasicMaterial({ color: STAGE_COLORS.edge }))));
    const front = res.track(slab(widthM + t, t, 0, -t / 2));
    content.add(
      new Mesh(front, res.track(new MeshBasicMaterial({ color: STAGE_COLORS.downstageEdge }))),
    );

    // Axes hint at the origin: x red, upstage (y) green, up (z) blue.
    content.add(this.#axes());

    // Flat labels, readable from the audience.
    if (this.#labels.upstage) content.add(this.#floorLabel(this.#labels.upstage, 0, depthM + 1.1));
    if (this.#labels.audience) content.add(this.#floorLabel(this.#labels.audience, 0, -1.3));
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

  #floorLabel(text: string, venueX: number, venueY: number): Mesh {
    const res = this.#resources;
    const made = createTextTexture(text, { color: '#7d8b98', height: 96, weight: '600' });
    const height = 0.7;
    const geometry = res.track(new PlaneGeometry(height * (made?.aspect ?? 4), height));
    geometry.rotateX(-Math.PI / 2);
    const material = res.track(
      new MeshBasicMaterial({
        transparent: true,
        depthWrite: false,
        opacity: made ? 0.9 : 0,
        ...(made ? { map: res.track(made.texture) } : {}),
      }),
    );
    const mesh = new Mesh(geometry, material);
    mesh.position.set(...venueToThree(venueX, venueY, 0.012));
    mesh.name = 'floor-label';
    return mesh;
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
