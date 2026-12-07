import { roomObjectCorners } from '@beacon/core';
import type { RoomObject } from '@beacon/core';
import {
  DoubleSide,
  EdgesGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Sprite,
  SpriteMaterial,
} from 'three';
import type { BufferGeometry, Object3D } from 'three';
import { venueToThree } from '../coords.js';
import type { SceneContext, SceneLayer } from './layer.js';
import { createTextTexture } from './resources.js';
import { buildRoomShape, DEFAULT_COLORS, SLOT_COLORS } from './room-shapes.js';
import type { ShapeSlot } from './room-shapes.js';

/** Height of a name above the top of its object, and the text height, meters. */
const LABEL_LIFT = 0.28;
const LABEL_HEIGHT = 0.3;
/** The outline of a stage deck: its edges stay visible against a dark floor and background. */
const STAGE_EDGE_COLOR = '#8796a6';

/** The venue's floor setting as the stage objects see it (`venueSceneSchema.floor`). */
export interface DeckFloor {
  visible: boolean;
  /** `#rrggbb` deck color for stages without a color of their own. */
  color?: string | undefined;
}

interface Entry {
  /** What the geometry depends on; the name and drawing order do not. */
  shape: string;
  textKey: string;
  group: Group;
  geometries: BufferGeometry[];
  label: Sprite | null;
  decal: Mesh | null;
  disposables: { dispose(): void }[];
}

/** What a debug read shows of the layer. */
export interface RoomLayerStats {
  objects: number;
  meshes: number;
  labels: number;
  triangles: number;
}

const shapeKey = (o: RoomObject): string =>
  JSON.stringify([
    o.type,
    o.x,
    o.y,
    o.widthM,
    o.depthM,
    o.heightM,
    o.rotationDeg,
    o.color ?? null,
    o.elevationM ?? null,
    o.points ?? null,
    o.count ?? null,
    o.spacingM ?? null,
  ]);

/**
 * The venue's room objects as low-poly solids: boxes for risers, cylinders for people and
 * drums, a lattice for trusses. Each object is one group holding one merged mesh per material,
 * so a few hundred objects cost a few hundred draw calls at most. Names float above as
 * billboards (a preference toggles them); a text object lies on the floor. Only objects that
 * changed are rebuilt, and everything the layer makes is disposed with it.
 */
export class RoomObjectsLayer implements SceneLayer {
  readonly id = 'room-objects';
  readonly #root = new Group();
  readonly #entries = new Map<string, Entry>();
  readonly #materials = new Map<string, MeshStandardMaterial>();
  #objects: readonly RoomObject[] = [];
  #context: SceneContext | null = null;
  #labels = true;
  #floor: DeckFloor = { visible: true };
  #disposed = false;

  constructor() {
    this.#root.name = 'room-objects';
  }

  attach(context: SceneContext): void {
    this.#context = context;
    context.scene.add(this.#root);
  }

  /** Show or hide the names above the objects. */
  setLabels(on: boolean): void {
    this.#labels = on;
    for (const entry of this.#entries.values()) if (entry.label) entry.label.visible = on;
    this.#context?.requestRender();
  }

  /**
   * The venue's floor setting: with the floor hidden (a 3D room model brings its own) the stage
   * decks are hidden too; a floor color is the color of a deck that has none of its own.
   */
  setFloor(floor: DeckFloor): void {
    if (floor.visible === this.#floor.visible && floor.color === this.#floor.color) return;
    this.#floor = { visible: floor.visible, color: floor.color };
    this.setObjects(this.#objects);
  }

  /** Make the scene show exactly these objects. */
  setObjects(objects: readonly RoomObject[]): void {
    if (this.#disposed) return;
    this.#objects = objects;
    const seen = new Set<string>();
    for (const object of objects) {
      seen.add(object.id);
      const shape =
        object.type === 'stage'
          ? `${shapeKey(object)}|${this.#floor.color ?? ''}|${this.#floor.visible}`
          : shapeKey(object);
      const textKey = `${object.type}|${object.name}|${object.type === 'label' ? object.depthM : ''}`;
      const existing = this.#entries.get(object.id);
      if (existing && existing.shape === shape && existing.textKey === textKey) continue;
      if (existing) this.#remove(object.id, existing);
      this.#entries.set(object.id, this.#build(object, shape, textKey));
    }
    for (const [id, entry] of [...this.#entries]) if (!seen.has(id)) this.#remove(id, entry);
    this.#context?.requestRender();
  }

  /** Venue points the camera should keep in view: the corners of every object. */
  positions(): { x: number; y: number; z: number }[] {
    const points: { x: number; y: number; z: number }[] = [];
    for (const o of this.#objects) {
      const z = (o.elevationM ?? 0) + o.heightM;
      if (o.points) {
        for (const p of o.points) points.push({ x: p.x, y: p.y, z });
      } else {
        for (const c of roomObjectCorners(o)) points.push({ x: c.x, y: c.y, z });
      }
    }
    return points;
  }

  stats(): RoomLayerStats {
    let meshes = 0;
    let labels = 0;
    let triangles = 0;
    for (const entry of this.#entries.values()) {
      if (entry.label) labels++;
      entry.group.traverse((node: Object3D) => {
        if (node instanceof Mesh) {
          meshes++;
          const g = node.geometry as BufferGeometry;
          triangles += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
        }
      });
    }
    return { objects: this.#entries.size, meshes, labels, triangles };
  }

  /** Object ids in the scene, with their world position (three.js axes); for tests. */
  placed(): { id: string; position: [number, number, number]; yaw: number }[] {
    return [...this.#entries].map(([id, entry]) => ({
      id,
      position: [entry.group.position.x, entry.group.position.y, entry.group.position.z],
      yaw: entry.group.rotation.y,
    }));
  }

  #material(slot: ShapeSlot, object: RoomObject): MeshStandardMaterial {
    const color =
      slot === 'main'
        ? (object.color ??
          (object.type === 'stage' ? this.#floor.color : undefined) ??
          DEFAULT_COLORS[object.type])
        : SLOT_COLORS[slot];
    const key = `${slot}|${color}`;
    let material = this.#materials.get(key);
    if (!material) {
      material = new MeshStandardMaterial({
        color,
        roughness: 0.85,
        metalness: 0.05,
        flatShading: true,
      });
      this.#materials.set(key, material);
    }
    return material;
  }

  #build(object: RoomObject, shape: string, textKey: string): Entry {
    const group = new Group();
    group.name = `room-${object.type}`;
    group.visible = object.type !== 'stage' || this.#floor.visible;
    const [px, py, pz] = venueToThree(object.x, object.y, object.elevationM ?? 0);
    group.position.set(px, py, pz);
    // Counter-clockwise seen from above is a turn about three.js' +y.
    group.rotation.y = (object.rotationDeg * Math.PI) / 180;
    const entry: Entry = {
      shape,
      textKey,
      group,
      geometries: [],
      label: null,
      decal: null,
      disposables: [],
    };

    const parts = buildRoomShape(object);
    for (const [slot, geometry] of Object.entries(parts) as [ShapeSlot, BufferGeometry][]) {
      entry.geometries.push(geometry);
      group.add(new Mesh(geometry, this.#material(slot, object)));
      if (object.type === 'stage' && slot === 'main') {
        const edges = new EdgesGeometry(geometry, 30);
        const material = new LineBasicMaterial({ color: STAGE_EDGE_COLOR });
        entry.geometries.push(edges);
        entry.disposables.push(material);
        const outline = new LineSegments(edges, material);
        outline.name = 'stage-outline';
        group.add(outline);
      }
    }

    const top = Math.max(object.heightM, object.type === 'person' ? 1.75 : 0.3);
    if (object.type === 'label') {
      this.#addDecal(entry, object);
    } else if (object.name) {
      this.#addLabel(entry, object.name, top + LABEL_LIFT);
    }
    this.#root.add(group);
    return entry;
  }

  #addLabel(entry: Entry, text: string, height: number): void {
    const made = createTextTexture(text, {
      color: '#f1f5f9',
      outline: '#05070a',
      height: 64,
      weight: '700',
    });
    if (!made) return;
    entry.disposables.push(made.texture);
    const material = new SpriteMaterial({
      map: made.texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    entry.disposables.push(material);
    const sprite = new Sprite(material);
    sprite.scale.set(LABEL_HEIGHT * made.aspect, LABEL_HEIGHT, 1);
    sprite.position.set(0, height, 0);
    sprite.renderOrder = 20;
    sprite.name = 'room-label';
    sprite.visible = this.#labels;
    entry.label = sprite;
    entry.group.add(sprite);
  }

  /** A text object: the words lie on the floor, upstage at the top like the plan. */
  #addDecal(entry: Entry, object: RoomObject): void {
    if (!object.name) return;
    const made = createTextTexture(object.name, {
      color: object.color ?? '#e5eaef',
      height: 96,
      weight: '600',
    });
    if (!made) return;
    entry.disposables.push(made.texture);
    const height = Math.max(object.depthM, 0.1);
    const geometry = new PlaneGeometry(height * made.aspect, height);
    geometry.rotateX(-Math.PI / 2);
    entry.disposables.push(geometry);
    const material = new MeshStandardMaterial({
      map: made.texture,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      emissive: '#ffffff',
      emissiveMap: made.texture,
      emissiveIntensity: 0.6,
    });
    entry.disposables.push(material);
    const mesh = new Mesh(geometry, material);
    mesh.position.y = 0.02;
    mesh.name = 'room-text';
    entry.decal = mesh;
    entry.group.add(mesh);
  }

  #remove(id: string, entry: Entry): void {
    this.#entries.delete(id);
    entry.group.removeFromParent();
    for (const geometry of entry.geometries) geometry.dispose();
    for (const item of entry.disposables) item.dispose();
  }

  dispose(): void {
    this.#disposed = true;
    for (const [id, entry] of [...this.#entries]) this.#remove(id, entry);
    for (const material of this.#materials.values()) material.dispose();
    this.#materials.clear();
    this.#root.removeFromParent();
    this.#context = null;
  }
}
