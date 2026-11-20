/**
 * Pure 3D helpers shared by the server (MVR import) and the web 3D view: rotation conventions,
 * the Beacon <-> glTF axis mapping, MVR matrices and the room model transform. No I/O.
 *
 * ## Beacon's frame
 *
 * Meters, right-handed, **z up**. `x` runs to audience-right, `y` away from the audience
 * (upstage), `z` is height; the origin is the downstage centre at floor level (see
 * `venuePlanSchema`). Fixture `position` is in this frame.
 *
 * ## Fixture rotation (degrees)
 *
 * `rotation = { x, y, z }` describes the fixture's local frame in the Beacon frame:
 *
 *     R = Rz(z) * Ry(y) * Rx(x)
 *
 * (extrinsic: turn about the world X axis first, then world Y, then world Z; every angle is a
 * right-handed rotation, so a positive `z` turns counter-clockwise seen from above, matching
 * the 2D plan). With `rotation = {0,0,0}` the fixture's local axes equal the world axes, the
 * same convention as GDTF/MVR: local `-z` is where an upright moving head's beam points when
 * pan/tilt are centred and the fixture hangs from a rig (straight down), local `-y` is the
 * front of the fixture (it faces the audience). A fixture standing on the floor shooting up
 * has `rotation.x = 180`.
 */

import type { Vec3 } from './schemas/common.js';

const DEG = Math.PI / 180;

/** A 3x3 rotation matrix, row-major: `[r00, r01, r02, r10, r11, r12, r20, r21, r22]`. */
export type Mat3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** A pose in the Beacon frame: meters and degrees (see the fixture rotation convention). */
export interface Pose {
  position: Vec3;
  rotation: Vec3;
}

const wrap180 = (deg: number): number => {
  const wrapped = ((((deg + 180) % 360) + 360) % 360) - 180;
  // Keep +180 as 180 (a flipped fixture), not -180, and avoid -0.
  if (wrapped === -180 && deg > 0) return 180;
  return wrapped === 0 ? 0 : wrapped;
};

const clean = (n: number, digits = 6): number => {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return r === 0 ? 0 : r;
};

/** `R = Rz(z) * Ry(y) * Rx(x)` as a row-major matrix; angles in degrees. */
export function rotationMatrix(rotation: Vec3): Mat3 {
  const [sa, ca] = [Math.sin(rotation.x * DEG), Math.cos(rotation.x * DEG)];
  const [sb, cb] = [Math.sin(rotation.y * DEG), Math.cos(rotation.y * DEG)];
  const [sc, cc] = [Math.sin(rotation.z * DEG), Math.cos(rotation.z * DEG)];
  return [
    cb * cc,
    sa * sb * cc - ca * sc,
    ca * sb * cc + sa * sc,
    cb * sc,
    sa * sb * sc + ca * cc,
    ca * sb * sc - sa * cc,
    -sb,
    sa * cb,
    ca * cb,
  ];
}

/** Rotation matrix to `{x, y, z}` degrees (inverse of {@link rotationMatrix}); angles in (-180, 180]. */
export function matrixToRotation(m: Mat3): Vec3 {
  const sb = Math.max(-1, Math.min(1, -m[6]));
  const y = Math.asin(sb);
  let x: number;
  let z: number;
  if (Math.abs(sb) < 0.999999) {
    x = Math.atan2(m[7], m[8]);
    z = Math.atan2(m[3], m[0]);
  } else {
    // Gimbal lock (y = +-90): x and z turn about the same axis; put it all into x.
    z = 0;
    x = sb > 0 ? Math.atan2(m[1], m[2]) : Math.atan2(-m[1], -m[2]);
  }
  return {
    x: wrap180(clean(x / DEG, 4)),
    y: wrap180(clean(y / DEG, 4)),
    z: wrap180(clean(z / DEG, 4)),
  };
}

// ---- Beacon <-> glTF axes ---------------------------------------------------------------

/**
 * Beacon (x right, y upstage, z up) to glTF (x right, y up, z toward the viewer):
 * `(x, y, z) -> (x, z, -y)`. A proper rotation (-90 degrees about X): the audience looks along
 * Beacon `+y`, which is glTF `-z`, the direction a default glTF camera looks.
 */
export function beaconToGltf(v: Vec3): Vec3 {
  return { x: v.x, y: v.z, z: v.y === 0 ? 0 : -v.y };
}

/** glTF (y up) to Beacon (z up): `(x, y, z) -> (x, -z, y)`. Inverse of {@link beaconToGltf}. */
export function gltfToBeacon(v: Vec3): Vec3 {
  return { x: v.x, y: v.z === 0 ? 0 : -v.z, z: v.y };
}

// ---- MVR matrices -----------------------------------------------------------------------

/**
 * An affine transform as MVR writes it, `{u},{v},{w},{o}`: `u`, `v`, `w` are the images of the
 * local X, Y and Z axes (the columns of the rotation) and `o` the origin. Units are millimeters
 * in an MVR file; this type does not care.
 */
export interface MvrMatrix {
  u: Vec3;
  v: Vec3;
  w: Vec3;
  o: Vec3;
}

export const IDENTITY_MATRIX: MvrMatrix = {
  u: { x: 1, y: 0, z: 0 },
  v: { x: 0, y: 1, z: 0 },
  w: { x: 0, y: 0, z: 1 },
  o: { x: 0, y: 0, z: 0 },
};

/**
 * Parse an MVR `Matrix` text such as `{1,0,0}{0,1,0}{0,0,1}{0,0,0}`. Accepts spaces and
 * scientific notation. Returns `null` when it does not hold four finite triples.
 */
export function parseMvrMatrix(text: string): MvrMatrix | null {
  const groups = [...text.matchAll(/\{([^{}]*)\}/g)].map((m) =>
    (m[1] ?? '').split(',').map((n) => Number(n.trim())),
  );
  if (groups.length !== 4) return null;
  const vecs: Vec3[] = [];
  for (const g of groups) {
    if (g.length !== 3 || g.some((n) => !Number.isFinite(n))) return null;
    vecs.push({ x: g[0] as number, y: g[1] as number, z: g[2] as number });
  }
  const [u, v, w, o] = vecs as [Vec3, Vec3, Vec3, Vec3];
  return { u, v, w, o };
}

/** Row-major rotation part of an MVR matrix (columns are u, v, w). */
function rotationOf(m: MvrMatrix): Mat3 {
  return [m.u.x, m.v.x, m.w.x, m.u.y, m.v.y, m.w.y, m.u.z, m.v.z, m.w.z];
}

const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);

/** Normalised rotation of a matrix that may carry scale or shear (Gram-Schmidt on u, v, w). */
function orthonormal(m: MvrMatrix): Mat3 {
  const nu = norm(m.u) || 1;
  const u = { x: m.u.x / nu, y: m.u.y / nu, z: m.u.z / nu };
  const dotUV = u.x * m.v.x + u.y * m.v.y + u.z * m.v.z;
  let v = { x: m.v.x - dotUV * u.x, y: m.v.y - dotUV * u.y, z: m.v.z - dotUV * u.z };
  const nv = norm(v);
  if (nv < 1e-12) v = { x: -u.y, y: u.x, z: 0 };
  const nv2 = norm(v) || 1;
  v = { x: v.x / nv2, y: v.y / nv2, z: v.z / nv2 };
  // w = u x v keeps the result a proper rotation even for mirrored input.
  const w = {
    x: u.y * v.z - u.z * v.y,
    y: u.z * v.x - u.x * v.z,
    z: u.x * v.y - u.y * v.x,
  };
  return rotationOf({ u, v, w, o: m.o });
}

/** `parent * child` (apply `child` first): the child's matrix is relative to its parent. */
export function composeMatrices(parent: MvrMatrix, child: MvrMatrix): MvrMatrix {
  const rp = rotationOf(parent);
  const apply = (v: Vec3): Vec3 => ({
    x: rp[0] * v.x + rp[1] * v.y + rp[2] * v.z,
    y: rp[3] * v.x + rp[4] * v.y + rp[5] * v.z,
    z: rp[6] * v.x + rp[7] * v.y + rp[8] * v.z,
  });
  const o = apply(child.o);
  return {
    u: apply(child.u),
    v: apply(child.v),
    w: apply(child.w),
    o: { x: o.x + parent.o.x, y: o.y + parent.o.y, z: o.z + parent.o.z },
  };
}

/**
 * A fixture pose in the Beacon frame from an MVR matrix. MVR is right-handed, z up, with the
 * same axes as Beacon, so there is no axis change: the origin is scaled from millimeters
 * (`unit: 'mm'`, the MVR unit; or `'m'`) to meters and the rotation (scale and shear removed)
 * is converted to Beacon's `Rz * Ry * Rx` degrees (see the module comment).
 */
export function matrixToPose(matrix: MvrMatrix, unit: 'mm' | 'm' = 'mm'): Pose {
  const k = unit === 'mm' ? 0.001 : 1;
  return {
    position: {
      x: clean(matrix.o.x * k),
      y: clean(matrix.o.y * k),
      z: clean(matrix.o.z * k),
    },
    rotation: matrixToRotation(orthonormal(matrix)),
  };
}

/** Inverse of {@link matrixToPose}: the MVR matrix of a fixture pose (`unit` of the origin). */
export function poseToMatrix(pose: Pose, unit: 'mm' | 'm' = 'mm'): MvrMatrix {
  const k = unit === 'mm' ? 1000 : 1;
  const r = rotationMatrix(pose.rotation);
  return {
    u: { x: r[0], y: r[3], z: r[6] },
    v: { x: r[1], y: r[4], z: r[7] },
    w: { x: r[2], y: r[5], z: r[8] },
    o: { x: pose.position.x * k, y: pose.position.y * k, z: pose.position.z * k },
  };
}

/** The unit-length direction a fixture's local `-z` axis (its beam at pan/tilt centred) points to. */
export function fixtureBeamDirection(rotation: Vec3): Vec3 {
  const r = rotationMatrix(rotation);
  return { x: -r[2], y: -r[5], z: -r[8] };
}

// ---- Room model transform ---------------------------------------------------------------

export const SCENE_UNITS = ['m', 'mm', 'cm', 'in', 'ft'] as const;
export type SceneUnit = (typeof SCENE_UNITS)[number];

/** Meters per unit. */
export const SCENE_UNIT_METERS: Readonly<Record<SceneUnit, number>> = {
  m: 1,
  mm: 0.001,
  cm: 0.01,
  in: 0.0254,
  ft: 0.3048,
};

/** The placement of a room model; the fields of `sceneModelSchema` the transform needs. */
export interface SceneModelPlacement {
  position: Vec3;
  rotationDeg: Vec3;
  scale: number;
  units: SceneUnit;
  upAxis: 'y' | 'z';
}

/** A 4x4 matrix in column-major order (the layout of `THREE.Matrix4.elements` / `fromArray`). */
export type Mat4 = number[];

/**
 * The matrix that places a room model, as loaded from its glTF file (model units, the file's
 * own up axis), in the scene. For a vertex `v` of the file:
 *
 *     p_beacon = position + R(rotationDeg) * ( scale * unitMeters * A(upAxis) * v )
 *
 * with `A('z')` = identity (the file already uses Beacon's z-up axes) and `A('y')` =
 * {@link gltfToBeacon} (the glTF default: y up, audience looks along -z). `R` is
 * {@link rotationMatrix}. So the order is: units, axis mapping, uniform scale, rotation,
 * translation. `scale` multiplies on top of `units`.
 *
 * `space: 'beacon'` returns the matrix to Beacon's z-up frame (use it when the scene is drawn
 * z-up); `space: 'gltf'` returns the matrix to a y-up scene where Beacon points were first
 * mapped with {@link beaconToGltf} (the usual three.js setup, no camera juggling):
 * `p_gltf = beaconToGltf(p_beacon)`.
 */
export function sceneModelMatrix(model: SceneModelPlacement, space: 'beacon' | 'gltf'): Mat4 {
  const s = model.scale * SCENE_UNIT_METERS[model.units];
  // Linear part (row-major 3x3) in Beacon space: R * s * A.
  const r = rotationMatrix(model.rotationDeg);
  // A('y') as row-major: (x, y, z) -> (x, -z, y).
  const a: Mat3 = model.upAxis === 'y' ? [1, 0, 0, 0, 0, -1, 0, 1, 0] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const lin: number[] = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += (r[i * 3 + k] as number) * (a[k * 3 + j] as number);
      lin.push(sum * s);
    }
  }
  let rows = lin;
  let t = [model.position.x, model.position.y, model.position.z];
  if (space === 'gltf') {
    // Prepend C = beaconToGltf: rows (x, z, -y).
    const c = [rows.slice(0, 3), rows.slice(6, 9), rows.slice(3, 6).map((n) => -n)] as number[][];
    rows = c.flat();
    t = [t[0] as number, t[2] as number, -(t[1] as number)];
  }
  const z = (n: number): number => (n === 0 ? 0 : n);
  // Column-major 4x4.
  return [
    z(rows[0] as number),
    z(rows[3] as number),
    z(rows[6] as number),
    0,
    z(rows[1] as number),
    z(rows[4] as number),
    z(rows[7] as number),
    0,
    z(rows[2] as number),
    z(rows[5] as number),
    z(rows[8] as number),
    0,
    z(t[0] as number),
    z(t[1] as number),
    z(t[2] as number),
    1,
  ];
}
