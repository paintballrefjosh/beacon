import type { RoomObject, RoomObjectType } from '@beacon/core';
import type { BufferGeometry } from 'three';
import { BoxGeometry, CylinderGeometry, Matrix4, Quaternion, SphereGeometry, Vector3 } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Low-poly stand-ins for the room objects. Each object is described in its own frame, in meters:
 * x along its width, y along its depth (the front, toward the audience, is -y), z up from its
 * base. {@link buildRoomShape} turns that into one merged geometry per material slot, already in
 * three.js axes (y up, `(x, z, -y)`), so the scene only has to place and turn the group.
 */

/** Which material a part uses: the object's own color, or a fixed one for detail. */
export type ShapeSlot = 'main' | 'accent' | 'dark' | 'gold';

export const SLOT_COLORS: Readonly<Record<Exclude<ShapeSlot, 'main'>, string>> = {
  accent: '#dfe4ea',
  dark: '#2b3037',
  gold: '#c9a54a',
};

/** The color of an object that has none of its own. */
export const DEFAULT_COLORS: Readonly<Record<RoomObjectType, string>> = {
  // A deck lighter than the near-black floor and background, so the stage reads in 3D.
  stage: '#3a4552',
  rectangle: '#6f7c8a',
  ellipse: '#6f7c8a',
  line: '#9aa7b4',
  polyline: '#9aa7b4',
  truss: '#8e99a5',
  batten: '#8e99a5',
  pipe: '#8e99a5',
  person: '#4f8fc7',
  chair: '#7b6a58',
  'chair-row': '#7b6a58',
  'drum-kit': '#8a3b3b',
  piano: '#23272d',
  keyboard: '#33383f',
  podium: '#6b5a48',
  screen: '#20242a',
  label: '#cfd6dd',
};

export type ShapeGeometries = Partial<Record<ShapeSlot, BufferGeometry>>;

type Axis = 'x' | 'y' | 'z';

class Builder {
  readonly #parts: Partial<Record<ShapeSlot, BufferGeometry[]>> = {};

  #add(slot: ShapeSlot, geometry: BufferGeometry): void {
    (this.#parts[slot] ??= []).push(geometry);
  }

  /** An axis-aligned box: centre (cx, cy), from height z0 up by h. */
  box(slot: ShapeSlot, cx: number, cy: number, z0: number, w: number, d: number, h: number): void {
    const g = new BoxGeometry(Math.max(w, 0.001), Math.max(h, 0.001), Math.max(d, 0.001));
    g.translate(cx, z0 + h / 2, -cy);
    this.#add(slot, g);
  }

  /** A cylinder along `axis` (venue axes), elliptical with radii (ra, rb) across it. */
  cylinder(
    slot: ShapeSlot,
    cx: number,
    cy: number,
    zc: number,
    ra: number,
    rb: number,
    length: number,
    axis: Axis = 'z',
    sides = 14,
  ): void {
    const g = new CylinderGeometry(1, 1, Math.max(length, 0.001), sides);
    if (axis === 'z') g.scale(ra, 1, rb);
    else if (axis === 'x') {
      g.scale(rb, 1, ra);
      g.rotateZ(Math.PI / 2);
    } else {
      g.scale(ra, 1, rb);
      g.rotateX(Math.PI / 2);
    }
    g.translate(cx, zc, -cy);
    this.#add(slot, g);
  }

  sphere(slot: ShapeSlot, cx: number, cy: number, zc: number, radius: number): void {
    const g = new SphereGeometry(radius, 10, 8);
    g.translate(cx, zc, -cy);
    this.#add(slot, g);
  }

  /** A square-section bar between two points (venue axes). */
  segment(
    slot: ShapeSlot,
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    thickness: number,
  ): void {
    const from = new Vector3(a[0], a[2], -a[1]);
    const to = new Vector3(b[0], b[2], -b[1]);
    const length = from.distanceTo(to);
    if (length < 1e-6) return;
    const g = new BoxGeometry(length, thickness, thickness);
    const rotation = new Quaternion().setFromUnitVectors(
      new Vector3(1, 0, 0),
      to.clone().sub(from).normalize(),
    );
    const centre = from.clone().add(to).multiplyScalar(0.5);
    g.applyMatrix4(new Matrix4().compose(centre, rotation, new Vector3(1, 1, 1)));
    this.#add(slot, g);
  }

  build(): ShapeGeometries {
    const result: ShapeGeometries = {};
    for (const [slot, list] of Object.entries(this.#parts) as [ShapeSlot, BufferGeometry[]][]) {
      const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
      if (merged) result[slot] = merged;
      if (list.length > 1) for (const g of list) g.dispose();
    }
    return result;
  }
}

/** The merged geometries of one object, `{}` for the ones that are flat on the floor. */
export function buildRoomShape(o: RoomObject): ShapeGeometries {
  const b = new Builder();
  const w = o.widthM;
  const d = o.depthM;
  const h = o.heightM;
  switch (o.type) {
    case 'stage': {
      // A deck: flush with the floor at height 0 (a sliver under the 3D grid, which lies at
      // 4 mm), a riser above it. The downstage edge (front, -y) is picked out in amber.
      const high = h > 0.005 ? h : 0.002;
      b.box('main', 0, 0, 0, w, d, high);
      b.box('gold', 0, -d / 2 + 0.04, 0, w, 0.08, high + 0.004);
      break;
    }
    case 'rectangle':
      b.box('main', 0, 0, 0, w, d, Math.max(h, 0.02));
      break;
    case 'ellipse':
      b.cylinder('main', 0, 0, Math.max(h, 0.02) / 2, w / 2, d / 2, Math.max(h, 0.02), 'z', 24);
      break;
    case 'line':
    case 'polyline': {
      const points = o.points ?? [];
      const thick = Math.max(Math.min(d, 0.3), 0.06);
      const high = Math.max(h, 0.05);
      for (let i = 0; i + 1 < points.length; i++) {
        const p = points[i]!;
        const q = points[i + 1]!;
        // Points are plan coordinates; the group sits at the object's centre.
        b.segment(
          'main',
          [p.x - o.x, p.y - o.y, high / 2],
          [q.x - o.x, q.y - o.y, high / 2],
          Math.max(thick, high),
        );
      }
      break;
    }
    case 'truss': {
      const t = 0.04;
      const hx = w / 2;
      const hy = d / 2;
      for (const sx of [-1, 1]) {
        for (const sz of [0, 1]) {
          b.segment('main', [-hx, sx * hy, sz * h], [hx, sx * hy, sz * h], t);
        }
      }
      const cells = Math.max(2, Math.min(60, Math.round(w / Math.max(h, 0.2))));
      for (const sy of [-1, 1]) {
        for (let i = 0; i < cells; i++) {
          const x0 = -hx + (i / cells) * w;
          const x1 = -hx + ((i + 1) / cells) * w;
          const up = i % 2 === 0;
          b.segment('main', [x0, sy * hy, up ? 0 : h], [x1, sy * hy, up ? h : 0], t * 0.7);
        }
      }
      // Cross braces at the ends.
      for (const sx of [-1, 1]) b.segment('main', [sx * hx, -hy, 0], [sx * hx, hy, h], t * 0.7);
      break;
    }
    case 'batten':
      b.box('main', 0, 0, 0, w, Math.max(d, 0.05), Math.max(h, 0.05));
      break;
    case 'pipe': {
      const r = Math.max(d, h, 0.04) / 2;
      b.cylinder('main', 0, 0, r, r, r, w, 'x', 10);
      break;
    }
    case 'person': {
      const k = Math.max(h, 0.3) / 1.75;
      b.cylinder('dark', 0, 0, 0.4 * k, w * 0.3, d * 0.4, 0.8 * k);
      b.cylinder('main', 0, 0, 1.15 * k, w * 0.45, d * 0.5, 0.7 * k);
      b.sphere('accent', 0, 0, 1.6 * k, 0.12 * k * Math.max(w / 0.5, 0.5));
      break;
    }
    case 'chair':
      chair(b, 0, 0, w, d, Math.max(h, 0.3));
      break;
    case 'chair-row': {
      const count = o.count ?? 1;
      const spacing = o.spacingM ?? 0.55;
      for (let i = 0; i < count; i++) {
        chair(
          b,
          -w / 2 + spacing * (i + 0.5),
          0,
          Math.min(spacing * 0.9, 0.5),
          d,
          Math.max(h, 0.3),
        );
      }
      break;
    }
    case 'drum-kit':
      drumKit(b, w, d, h);
      break;
    case 'piano':
      piano(b, w, d, h);
      break;
    case 'keyboard': {
      const top = Math.max(h, 0.3);
      b.box('dark', 0, 0, top - 0.1, w, d, 0.1);
      b.box('accent', 0, -d * 0.15, top, w * 0.96, d * 0.6, 0.02);
      for (const sx of [-1, 1]) {
        b.segment('dark', [sx * w * 0.4, -d * 0.3, 0], [sx * w * 0.1, d * 0.3, top - 0.1], 0.04);
        b.segment('dark', [sx * w * 0.4, d * 0.3, 0], [sx * w * 0.1, -d * 0.3, top - 0.1], 0.04);
      }
      break;
    }
    case 'podium': {
      const top = Math.max(h, 0.3);
      b.box('main', 0, 0, 0, w * 0.85, d * 0.8, top * 0.88);
      b.box('accent', 0, 0, top * 0.88, w, d, top * 0.12);
      break;
    }
    case 'screen': {
      const high = Math.max(h, 0.3);
      b.box('dark', 0, 0, 0, w, Math.max(d, 0.04), high);
      b.box('accent', 0, -Math.max(d, 0.04) / 2 - 0.004, 0.05, w - 0.1, 0.01, high - 0.1);
      break;
    }
    case 'label':
      break;
  }
  return b.build();
}

function chair(b: Builder, cx: number, cy: number, w: number, d: number, h: number): void {
  const k = h / 0.9;
  const seatZ = 0.42 * k;
  b.box('main', cx, cy, seatZ, w, d, 0.06 * k);
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      b.box('dark', cx + sx * (w / 2 - 0.03), cy + sy * (d / 2 - 0.03), 0, 0.04, 0.04, seatZ);
    }
  }
  b.box('main', cx, cy + d / 2 - 0.03, seatZ + 0.06 * k, w, 0.05, h - seatZ - 0.06 * k);
}

function drumKit(b: Builder, w: number, d: number, h: number): void {
  const sx = w / 2;
  const sy = d / 1.8;
  const s = Math.min(sx, sy);
  const k = Math.max(h, 0.5) / 1.1;
  // The kit faces the audience (-y); the drummer sits upstage of it.
  b.cylinder('main', 0, -0.25 * sy, 0.3 * s * k, 0.28 * s, 0.28 * s, 0.5 * s, 'y', 18);
  b.cylinder('accent', 0, -0.25 * sy - 0.255 * s, 0.3 * s * k, 0.25 * s, 0.25 * s, 0.01, 'y', 18);
  b.cylinder('main', -0.4 * sx, 0.2 * sy, 0.55 * k, 0.17 * s, 0.17 * s, 0.16 * s, 'z', 14);
  b.cylinder('main', -0.15 * sx, -0.05 * sy, 0.72 * k, 0.13 * s, 0.13 * s, 0.14 * s, 'z', 12);
  b.cylinder('main', 0.2 * sx, -0.05 * sy, 0.72 * k, 0.14 * s, 0.14 * s, 0.15 * s, 'z', 12);
  b.cylinder('main', 0.55 * sx, 0.2 * sy, 0.3 * k, 0.2 * s, 0.2 * s, 0.45 * s, 'z', 14);
  b.cylinder('gold', -0.75 * sx, 0.05 * sy, 0.95 * k, 0.15 * s, 0.15 * s, 0.015, 'z', 14);
  b.cylinder('gold', -0.5 * sx, -0.4 * sy, 1.05 * k, 0.2 * s, 0.2 * s, 0.015, 'z', 14);
  b.cylinder('gold', 0.65 * sx, -0.4 * sy, 1.0 * k, 0.22 * s, 0.22 * s, 0.015, 'z', 14);
  b.cylinder('dark', -0.75 * sx, 0.05 * sy, 0.47 * k, 0.015, 0.015, 0.95 * k, 'z', 6);
  b.cylinder('dark', 0, 0.7 * sy, 0.24 * k, 0.17 * s, 0.17 * s, 0.05, 'z', 12);
  b.cylinder('dark', 0, 0.7 * sy, 0.12 * k, 0.02, 0.02, 0.24 * k, 'z', 6);
}

function piano(b: Builder, w: number, d: number, h: number): void {
  const k = Math.max(h, 0.5) / 1.0;
  b.box('dark', 0, d * 0.17, 0.62 * k, w, d * 0.66, 0.26 * k);
  b.box('dark', 0, -0.33 * d, 0.62 * k, w, d * 0.34, 0.05 * k);
  b.box('accent', 0, -0.3 * d, 0.67 * k, w * 0.94, d * 0.2, 0.04 * k);
  for (const [x, y] of [
    [-0.44, -0.42],
    [0.44, -0.42],
    [0, 0.42],
  ] as const) {
    b.cylinder('dark', x * w, y * d, 0.31 * k, 0.04, 0.04, 0.62 * k, 'z', 8);
  }
}

/** How many triangles a built shape has (tests and diagnostics). */
export function shapeTriangles(geometries: ShapeGeometries): number {
  let triangles = 0;
  for (const g of Object.values(geometries)) {
    triangles += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
  }
  return triangles;
}
