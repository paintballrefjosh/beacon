/**
 * Coordinate conventions of the 3D visualizer. Everything that converts between the venue
 * and three.js lives here, so there is exactly one place to read and test.
 *
 * **Beacon (venue) space** (`venuePlanSchema`): meters, right-handed, origin at the downstage
 * centre on the floor. +x is audience-right, +y runs upstage (away from the audience), +z is
 * up.
 *
 * **three.js space**: right-handed, y-up. The audience looks along -z, so
 * `three = (x, z, -y)`: venue x stays x, venue height becomes y and upstage becomes -z (the
 * audience is at +z). The mapping is a proper rotation (determinant +1), so rotations and
 * quaternions carry over unchanged in meaning.
 *
 * **Fixture rotation** (degrees, `fixture.rotation`): the fixture is modelled *hanging*. At
 * (0, 0, 0) its beam points straight down (-z), and its front faces the audience (-y), the
 * same as the 2D plan's yaw 0 and the GDTF/MVR rest pose. The rotation is the standard right-handed `R = Rz(z) * Ry(y) *
 * Rx(x)` in venue axes: z is the plan's yaw (counter-clockwise seen from above), x tips the
 * beam toward upstage (+y) for positive angles, y tips it toward -x. A fixed fixture's beam
 * is `R * (0, 0, -1)` (core's `fixtureBeamDirection`; a floor-standing fixture shooting up has x = 180); a moving head adds pan and tilt on top (`aim.ts`).
 */

import { beaconToGltf, gltfToBeacon, rotationMatrix } from '@beacon/core';
import type { Mat3 } from '@beacon/core';

export type Vec3Tuple = readonly [number, number, number];
/** 3x3 matrix, row-major (the type of `@beacon/core`'s `rotationMatrix`). */
export type { Mat3 };

/**
 * Venue (x right, y upstage, z up) to three.js (x right, y up, z toward the audience): core's
 * `beaconToGltf`, as a tuple so hot paths allocate nothing extra.
 */
export function venueToThree(x: number, y: number, z: number): [number, number, number] {
  const v = beaconToGltf({ x, y, z });
  return [v.x, v.y, v.z];
}

/** The inverse of {@link venueToThree} (core's `gltfToBeacon`). */
export function threeToVenue(x: number, y: number, z: number): [number, number, number] {
  const v = gltfToBeacon({ x, y, z });
  return [v.x, v.y, v.z];
}

export const IDENTITY: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function mul(a: Mat3, b: Mat3): Mat3 {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += (a[r * 3 + k] as number) * (b[k * 3 + c] as number);
      out[r * 3 + c] = sum;
    }
  }
  return out as unknown as Mat3;
}

/**
 * `Rz(z) * Ry(y) * Rx(x)` of the fixture rotation in degrees, in venue axes: core's
 * `rotationMatrix` (SPEC 4.3), so the web view and the server agree on every pose.
 */
export function fixtureRotation(rotationDeg: { x: number; y: number; z: number }): Mat3 {
  return rotationMatrix(rotationDeg);
}

/** Venue to three.js axes: `[[1,0,0],[0,0,1],[0,-1,0]]` (see {@link venueToThree}). */
const TO_THREE: Mat3 = [1, 0, 0, 0, 0, 1, 0, -1, 0];
const FROM_THREE: Mat3 = [1, 0, 0, 0, 0, -1, 0, 1, 0];

/** A rotation given in venue axes, expressed in three.js axes (`M * R * M^T`). */
export function rotationToThree(venue: Mat3): Mat3 {
  return mul(TO_THREE, mul(venue, FROM_THREE));
}

/** `m * (x, y, z)` written into `out` (a plain array or a typed array). */
export function mulMat3Vec(
  m: Mat3,
  x: number,
  y: number,
  z: number,
  out: { [index: number]: number },
): void {
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[3] * x + m[4] * y + m[5] * z;
  out[2] = m[6] * x + m[7] * y + m[8] * z;
}
