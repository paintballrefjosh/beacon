import { describe, expect, it } from 'vitest';
import {
  IDENTITY_MATRIX,
  beaconToGltf,
  composeMatrices,
  fixtureBeamDirection,
  gltfToBeacon,
  matrixToPose,
  matrixToRotation,
  parseMvrMatrix,
  poseToMatrix,
  rotationMatrix,
  sceneModelMatrix,
  venueSceneSchema,
} from '../src/index.js';
import type { Mat4, MvrMatrix, Vec3 } from '../src/index.js';

const close = (a: Vec3, b: Vec3, digits = 4): void => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
  expect(a.z).toBeCloseTo(b.z, digits);
};

const applyMat4 = (m: Mat4, v: Vec3): Vec3 => ({
  x: (m[0] as number) * v.x + (m[4] as number) * v.y + (m[8] as number) * v.z + (m[12] as number),
  y: (m[1] as number) * v.x + (m[5] as number) * v.y + (m[9] as number) * v.z + (m[13] as number),
  z: (m[2] as number) * v.x + (m[6] as number) * v.y + (m[10] as number) * v.z + (m[14] as number),
});

describe('parseMvrMatrix', () => {
  it('reads the four triples', () => {
    expect(parseMvrMatrix('{1,0,0}{0,1,0}{0,0,1}{1500,-200.5,6000}')).toEqual({
      u: { x: 1, y: 0, z: 0 },
      v: { x: 0, y: 1, z: 0 },
      w: { x: 0, y: 0, z: 1 },
      o: { x: 1500, y: -200.5, z: 6000 },
    });
    expect(parseMvrMatrix(' { 1 , 0 , 0 }\n{0,1,0}{0,0,1}{1e3,0,0} ')?.o.x).toBe(1000);
  });

  it('rejects anything else', () => {
    expect(parseMvrMatrix('')).toBeNull();
    expect(parseMvrMatrix('{1,0,0}{0,1,0}{0,0,1}')).toBeNull();
    expect(parseMvrMatrix('{1,0}{0,1,0}{0,0,1}{0,0,0}')).toBeNull();
    expect(parseMvrMatrix('{a,0,0}{0,1,0}{0,0,1}{0,0,0}')).toBeNull();
  });
});

describe('matrixToPose', () => {
  it('converts millimeters to meters and keeps the identity rotation', () => {
    const pose = matrixToPose({ ...IDENTITY_MATRIX, o: { x: 1500, y: -2000, z: 6250 } });
    expect(pose.position).toEqual({ x: 1.5, y: -2, z: 6.25 });
    expect(pose.rotation).toEqual({ x: 0, y: 0, z: 0 });
    expect(matrixToPose({ ...IDENTITY_MATRIX, o: { x: 1.5, y: 0, z: 2 } }, 'm').position).toEqual({
      x: 1.5,
      y: 0,
      z: 2,
    });
  });

  it('reads a 90 degree turn about z as rotation.z = 90 (counter-clockwise from above)', () => {
    // MVR: u is where the local x axis points; a ccw turn of 90 degrees sends x to +y.
    const m: MvrMatrix = {
      u: { x: 0, y: 1, z: 0 },
      v: { x: -1, y: 0, z: 0 },
      w: { x: 0, y: 0, z: 1 },
      o: { x: 0, y: 0, z: 0 },
    };
    expect(matrixToPose(m).rotation).toEqual({ x: 0, y: 0, z: 90 });
    // A fixture facing the audience (-y) after a 90 degree turn faces +x.
    close(rotationMatrixApply({ x: 0, y: 0, z: 90 }, { x: 0, y: -1, z: 0 }), { x: 1, y: 0, z: 0 });
  });

  it('reads 90 degree turns about x and y', () => {
    const aboutX: MvrMatrix = {
      u: { x: 1, y: 0, z: 0 },
      v: { x: 0, y: 0, z: 1 },
      w: { x: 0, y: -1, z: 0 },
      o: { x: 0, y: 0, z: 0 },
    };
    expect(matrixToPose(aboutX).rotation).toEqual({ x: 90, y: 0, z: 0 });
    const aboutY: MvrMatrix = {
      u: { x: 0, y: 0, z: -1 },
      v: { x: 0, y: 1, z: 0 },
      w: { x: 1, y: 0, z: 0 },
      o: { x: 0, y: 0, z: 0 },
    };
    expect(matrixToPose(aboutY).rotation).toEqual({ x: 0, y: 90, z: 0 });
  });

  it('a fixture hung from a rig points down; one standing on the floor points up', () => {
    const hung = matrixToPose(IDENTITY_MATRIX);
    close(fixtureBeamDirection(hung.rotation), { x: 0, y: 0, z: -1 });
    // Flipped over (rotated 180 about x): the beam points up.
    const standing = matrixToPose({
      u: { x: 1, y: 0, z: 0 },
      v: { x: 0, y: -1, z: 0 },
      w: { x: 0, y: 0, z: -1 },
      o: { x: 0, y: 2000, z: 0 },
    });
    expect(standing.rotation).toEqual({ x: 180, y: 0, z: 0 });
    expect(standing.position).toEqual({ x: 0, y: 2, z: 0 });
    close(fixtureBeamDirection(standing.rotation), { x: 0, y: 0, z: 1 });
  });

  it('round-trips arbitrary poses through poseToMatrix', () => {
    for (const rotation of [
      { x: 0, y: 0, z: 0 },
      { x: 30, y: -20, z: 135 },
      { x: -100, y: 45, z: -170 },
      { x: 180, y: 0, z: 45 },
      { x: 12, y: 89, z: 0 },
    ]) {
      const pose = { position: { x: 1.25, y: -3.5, z: 7 }, rotation };
      const back = matrixToPose(poseToMatrix(pose));
      close(back.position, pose.position);
      // Same orientation (angles may differ at gimbal lock): compare the matrices.
      const a = rotationMatrix(rotation);
      const b = rotationMatrix(back.rotation);
      a.forEach((n, i) => expect(b[i]).toBeCloseTo(n, 3));
    }
  });

  it('handles gimbal lock (y = +-90)', () => {
    const r = matrixToRotation(rotationMatrix({ x: 20, y: 90, z: 0 }));
    expect(r.y).toBe(90);
    const again = rotationMatrix(r);
    rotationMatrix({ x: 20, y: 90, z: 0 }).forEach((n, i) => expect(again[i]).toBeCloseTo(n, 4));
    expect(matrixToRotation(rotationMatrix({ x: 0, y: -90, z: 0 })).y).toBe(-90);
  });

  it('ignores scale on the matrix axes', () => {
    const m: MvrMatrix = {
      u: { x: 0, y: 2, z: 0 },
      v: { x: -2, y: 0, z: 0 },
      w: { x: 0, y: 0, z: 2 },
      o: { x: 0, y: 0, z: 0 },
    };
    expect(matrixToPose(m).rotation).toEqual({ x: 0, y: 0, z: 90 });
  });
});

function rotationMatrixApply(rotation: Vec3, v: Vec3): Vec3 {
  const r = rotationMatrix(rotation);
  return {
    x: r[0] * v.x + r[1] * v.y + r[2] * v.z,
    y: r[3] * v.x + r[4] * v.y + r[5] * v.z,
    z: r[6] * v.x + r[7] * v.y + r[8] * v.z,
  };
}

describe('composeMatrices', () => {
  it('applies the child inside the parent', () => {
    const parent: MvrMatrix = {
      u: { x: 0, y: 1, z: 0 },
      v: { x: -1, y: 0, z: 0 },
      w: { x: 0, y: 0, z: 1 },
      o: { x: 1000, y: 0, z: 0 },
    };
    const child: MvrMatrix = { ...IDENTITY_MATRIX, o: { x: 500, y: 0, z: 2000 } };
    const world = composeMatrices(parent, child);
    // The child sits 500 along the parent's x axis, which points to +y in the world.
    expect(world.o).toEqual({ x: 1000, y: 500, z: 2000 });
    expect(matrixToPose(world).rotation).toEqual({ x: 0, y: 0, z: 90 });
  });
});

describe('Beacon <-> glTF axes', () => {
  it('maps up to up and upstage to -z', () => {
    expect(beaconToGltf({ x: 1, y: 2, z: 3 })).toEqual({ x: 1, y: 3, z: -2 });
    expect(gltfToBeacon({ x: 1, y: 3, z: -2 })).toEqual({ x: 1, y: 2, z: 3 });
    expect(beaconToGltf({ x: 0, y: 1, z: 0 })).toEqual({ x: 0, y: 0, z: -1 });
    expect(beaconToGltf({ x: 0, y: 0, z: 1 })).toEqual({ x: 0, y: 1, z: 0 });
  });

  it('round-trips', () => {
    const v = { x: -4, y: 7.5, z: 0.25 };
    expect(gltfToBeacon(beaconToGltf(v))).toEqual(v);
  });
});

describe('sceneModelMatrix', () => {
  const base = {
    position: { x: 0, y: 0, z: 0 },
    rotationDeg: { x: 0, y: 0, z: 0 },
    scale: 1,
    units: 'm' as const,
    upAxis: 'y' as const,
  };

  it('is the axis mapping for a default y-up model in meters', () => {
    const m = sceneModelMatrix(base, 'beacon');
    close(applyMat4(m, { x: 1, y: 2, z: 3 }), gltfToBeacon({ x: 1, y: 2, z: 3 }));
    // In glTF space (y up) a default model is untouched.
    close(applyMat4(sceneModelMatrix(base, 'gltf'), { x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3 });
  });

  it('applies units, scale, rotation then position, in that order', () => {
    const model = {
      position: { x: 10, y: 20, z: 30 },
      rotationDeg: { x: 0, y: 0, z: 90 },
      scale: 2,
      units: 'mm' as const,
      upAxis: 'z' as const,
    };
    // v = 1000 mm along x -> 1 m -> x2 = 2 m -> rotated 90 about z = 2 m along y -> + position.
    close(applyMat4(sceneModelMatrix(model, 'beacon'), { x: 1000, y: 0, z: 0 }), {
      x: 10,
      y: 22,
      z: 30,
    });
  });

  it('the gltf-space matrix agrees with mapping the beacon-space result', () => {
    const model = {
      position: { x: 3, y: -4, z: 1.5 },
      rotationDeg: { x: 10, y: 20, z: 130 },
      scale: 1.5,
      units: 'ft' as const,
      upAxis: 'y' as const,
    };
    const v = { x: 0.3, y: 1.2, z: -2 };
    const inBeacon = applyMat4(sceneModelMatrix(model, 'beacon'), v);
    close(applyMat4(sceneModelMatrix(model, 'gltf'), v), beaconToGltf(inBeacon));
  });
});

describe('venueSceneSchema', () => {
  it('fills the defaults', () => {
    expect(venueSceneSchema.parse({})).toEqual({
      haze: { enabled: false, density: 0.3 },
      floor: { visible: true },
    });
  });
});
