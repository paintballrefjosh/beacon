import { newId } from '@beacon/core';
import type { FixtureId } from '@beacon/core';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beamDirection, resolveAim } from '../src/lib/viz/aim.js';
import type { Aim, AimConfig, AimRanges } from '../src/lib/viz/aim.js';
import {
  MAX_BEAM_ANGLE_DEG,
  MIN_BEAM_ANGLE_DEG,
  beamAngleDeg,
  beamOpacity,
  emits,
  floorDistance,
  spotEllipse,
  spotOpacity,
  strobeGain,
} from '../src/lib/viz/beam.js';
import {
  boundsOf,
  fitDistance,
  frameSphere,
  parseCameraState,
  presetCamera,
  stagePoints,
} from '../src/lib/viz/camera.js';
import {
  fixtureRotation,
  mulMat3Vec,
  rotationToThree,
  threeToVenue,
  venueToThree,
} from '../src/lib/viz/coords.js';
import { makeVisualEnricher, shutterState } from '../src/lib/viz/extras.js';
import { toVizFixture } from '../src/lib/viz/fixture-model.js';
import { DEFAULT_PREFS, loadPrefs, savePrefs } from '../src/lib/viz/prefs.js';
import { lookOf } from '../src/lib/plan/visual.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const near = (actual: ArrayLike<number>, expected: number[], digits = 6) =>
  expected.forEach((e, i) => expect(actual[i]).toBeCloseTo(e, digits));

const id = newId<FixtureId>();

describe('coordinate mapping', () => {
  it('maps venue (x right, y upstage, z up) to three (x right, y up, z toward the audience)', () => {
    expect(venueToThree(2, 5, 3)).toEqual([2, 3, -5]);
    expect(venueToThree(0, 0, 0)).toEqual([0, 0, -0]);
    // Upstage is away from the audience: more negative z; the audience is at +z.
    expect(venueToThree(0, 10, 0)[2]).toBeLessThan(venueToThree(0, -10, 0)[2]);
  });

  it('round-trips', () => {
    const [x, y, z] = venueToThree(-3.5, 7.25, 4.5);
    expect(threeToVenue(x, y, z)).toEqual([-3.5, 7.25, 4.5]);
  });

  it('rotates like the 2D plan: yaw 0 faces the audience, positive z is counter-clockwise', () => {
    const out = new Float64Array(3);
    // The fixture front is -y at yaw 0 (towards the audience); +90 turns it to +x (audience right).
    mulMat3Vec(fixtureRotation({ x: 0, y: 0, z: 90 }), 0, -1, 0, out);
    near(out, [1, 0, 0]);
    mulMat3Vec(fixtureRotation({ x: 0, y: 0, z: 180 }), 0, -1, 0, out);
    near(out, [0, 1, 0]);
  });

  it('the beam of an unrotated fixture points straight down; x pitches it upstage, y to -x', () => {
    const out = new Float64Array(3);
    mulMat3Vec(fixtureRotation({ x: 0, y: 0, z: 0 }), 0, 0, -1, out);
    near(out, [0, 0, -1]);
    mulMat3Vec(fixtureRotation({ x: 90, y: 0, z: 0 }), 0, 0, -1, out);
    near(out, [0, 1, 0]);
    mulMat3Vec(fixtureRotation({ x: 0, y: 90, z: 0 }), 0, 0, -1, out);
    near(out, [-1, 0, 0]);
  });

  it('a rotation in three axes acts on mapped vectors like the venue rotation on the originals', () => {
    const rotation = { x: 20, y: -35, z: 70 };
    const venue = fixtureRotation(rotation);
    const m = rotationToThree(venue);
    const matrix = new Matrix4().set(
      m[0],
      m[1],
      m[2],
      0,
      m[3],
      m[4],
      m[5],
      0,
      m[6],
      m[7],
      m[8],
      0,
      0,
      0,
      0,
      1,
    );
    const q = new Quaternion().setFromRotationMatrix(matrix);
    const v = new Float64Array(3);
    mulMat3Vec(venue, 0.3, -0.8, -0.5, v);
    const expected = venueToThree(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
    const mapped = new Vector3(...venueToThree(0.3, -0.8, -0.5)).applyQuaternion(q);
    near([mapped.x, mapped.y, mapped.z], expected);
  });
});

const config = (over: Partial<AimConfig> = {}): AimConfig => ({
  invertPan: false,
  invertTilt: false,
  swapPanTilt: false,
  panOffsetDeg: 0,
  tiltOffsetDeg: 0,
  ...over,
});
const ranges = (over: Partial<AimRanges> = {}): AimRanges => ({
  panRangeDeg: 540,
  tiltRangeDeg: 270,
  panKnown: true,
  tiltKnown: true,
  ...over,
});
const aim = (c: AimConfig, r: AimRanges, pan: number | null, tilt: number | null): Aim =>
  resolveAim({ panDeg: 0, tiltDeg: 0 }, c, r, pan, tilt);

describe('pan and tilt to degrees (invert, swap, offset)', () => {
  it('maps the normalized values onto the physical range, centre = 0', () => {
    expect(aim(config(), ranges(), 0.5, 0.5)).toEqual({ panDeg: 0, tiltDeg: 0 });
    near(Object.values(aim(config(), ranges(), 1, 0)), [270, -135]);
    near(Object.values(aim(config(), ranges(), 0.5 + 90 / 540, 0.5 + 30 / 270)), [90, 30]);
    // No pan or tilt at all (a fixed fixture): centre.
    expect(aim(config(), ranges(), null, null)).toEqual({ panDeg: 0, tiltDeg: 0 });
  });

  it('inverts pan and tilt independently', () => {
    near(Object.values(aim(config({ invertPan: true }), ranges(), 0.75, 0.75)), [-135, 67.5]);
    near(Object.values(aim(config({ invertTilt: true }), ranges(), 0.75, 0.75)), [135, -67.5]);
  });

  it('adds the offset in degrees as a fraction of the range, then inverts', () => {
    near(Object.values(aim(config({ panOffsetDeg: 27 }), ranges(), 0.5, 0.5)), [27, 0]);
    near(Object.values(aim(config({ tiltOffsetDeg: -13.5 }), ranges(), 0.5, 0.5)), [0, -13.5]);
    // Offset first, mirror after: 0.5 + 0.05 = 0.55, inverted 0.45.
    near(
      Object.values(aim(config({ panOffsetDeg: 27, invertPan: true }), ranges(), 0.5, 0.5)),
      [-27, 0],
    );
    // It clamps at the end of the travel.
    near(Object.values(aim(config({ panOffsetDeg: 1000 }), ranges(), 0.5, 0.5)), [270, 0]);
  });

  it('ignores an offset when the profile does not state the range (as the engine does)', () => {
    expect(aim(config({ panOffsetDeg: 45 }), ranges({ panKnown: false }), 0.5, 0.5)).toEqual({
      panDeg: 0,
      tiltDeg: 0,
    });
  });

  it('swap makes the Pan attribute drive the tilt axis and Tilt the pan axis', () => {
    // Pan attribute 0.75 -> tilt channel 0.75 -> 0.25 * 270 = 67.5 degrees of tilt.
    near(Object.values(aim(config({ swapPanTilt: true }), ranges(), 0.75, 0.5)), [0, 67.5]);
    near(Object.values(aim(config({ swapPanTilt: true }), ranges(), 0.5, 0.75)), [135, 0]);
    // Invert stays with the attribute; the offset is scaled by the range of the channel driven.
    near(
      Object.values(aim(config({ swapPanTilt: true, invertPan: true }), ranges(), 0.75, 0.5)),
      [0, -67.5],
    );
    near(
      Object.values(aim(config({ swapPanTilt: true, panOffsetDeg: 27 }), ranges(), 0.5, 0.5)),
      [0, 27],
    );
    // Swap needs both attributes: with only a pan it does nothing.
    near(Object.values(aim(config({ swapPanTilt: true }), ranges(), 0.75, null)), [135, 0]);
  });

  it('points a hanging head: centre is straight down, tilt leans to the front, pan turns it ccw', () => {
    const out = new Float64Array(3);
    const upright = fixtureRotation({ x: 0, y: 0, z: 0 });
    beamDirection(out, upright, 0, 0);
    near(out, [0, 0, -1]);
    // Tilt 90 degrees, pan 0: horizontal toward the audience (-y).
    beamDirection(out, upright, 0, 90);
    near(out, [0, -1, 0]);
    // Pan 90 degrees turns the lean counter-clockwise seen from above: to +x (audience right).
    beamDirection(out, upright, 90, 90);
    near(out, [1, 0, 0]);
    // 30 degrees off vertical, to +x.
    beamDirection(out, upright, 90, 30);
    near(out, [0.5, 0, -Math.cos(Math.PI / 6)]);
    // The fixture rotation turns the whole thing: yaw 90 sends the front to +x.
    beamDirection(out, fixtureRotation({ x: 0, y: 0, z: 90 }), 0, 90);
    near(out, [1, 0, 0]);
    // Rolled upside down (a head standing on the floor): home points up.
    beamDirection(out, fixtureRotation({ x: 180, y: 0, z: 0 }), 0, 0);
    near(out, [0, 0, 1]);
    // Always a unit vector.
    beamDirection(out, fixtureRotation({ x: 12, y: -40, z: 130 }), 77, 41);
    expect(Math.hypot(out[0] ?? 0, out[1] ?? 0, out[2] ?? 0)).toBeCloseTo(1, 9);
  });
});

describe('beam: zoom, intensity, shutter, floor', () => {
  it('interpolates the beam angle between the profile range by zoom', () => {
    expect(beamAngleDeg([10, 50], 0)).toBe(10);
    expect(beamAngleDeg([10, 50], 1)).toBe(50);
    expect(beamAngleDeg([10, 50], 0.25)).toBe(20);
    expect(beamAngleDeg([10, 50], 2)).toBe(50);
    // No zoom attribute: the middle of the range; no range: 25 degrees.
    expect(beamAngleDeg([10, 50], null)).toBe(30);
    expect(beamAngleDeg(null, 0.9)).toBe(25);
    expect(beamAngleDeg([50, 10], 1)).toBe(50);
    expect(beamAngleDeg([0.2, 400], 1)).toBe(MAX_BEAM_ANGLE_DEG);
    expect(beamAngleDeg([0.2, 0.4], 0)).toBe(MIN_BEAM_ANGLE_DEG);
  });

  it('maps intensity to opacity: dark is zero, brighter is more, wide beams are thinner', () => {
    expect(beamOpacity(0, 25)).toBe(0);
    expect(beamOpacity(0.5, 25)).toBeLessThan(beamOpacity(1, 25));
    expect(beamOpacity(1, 60)).toBeLessThan(beamOpacity(1, 10));
    expect(beamOpacity(1, 25)).toBeLessThan(0.6);
    expect(spotOpacity(0)).toBe(0);
    expect(spotOpacity(1)).toBeLessThanOrEqual(1);
    expect(spotOpacity(0.5)).toBeLessThan(spotOpacity(1));
  });

  it('emits only when lit, not black and the shutter is open', () => {
    const look = (over: object = {}) => ({
      ...lookOf({ fixtureId: id, intensity: 1, color: { r: 1, g: 0, b: 0 } }),
      ...over,
    });
    expect(emits(look())).toBe(true);
    expect(emits(look({ intensity: 0, alpha: 0 }))).toBe(false);
    expect(emits(look({ shutterClosed: true }))).toBe(false);
    expect(emits(lookOf({ fixtureId: id, intensity: 1, color: { r: 0, g: 0, b: 0 } }))).toBe(false);
  });

  it('strobes as a 50 % square wave and is steady without a rate', () => {
    expect(strobeGain(0, 3.3)).toBe(1);
    expect(strobeGain(4, 0)).toBe(1);
    expect(strobeGain(4, 0.1)).toBe(1);
    expect(strobeGain(4, 0.13)).toBe(0);
    expect(strobeGain(4, 0.26)).toBe(1);
  });

  it('finds the floor along the beam and the footprint of the spot', () => {
    expect(floorDistance(5, -1)).toBeCloseTo(5);
    expect(floorDistance(5, -0.5)).toBeCloseTo(10);
    expect(floorDistance(5, 0)).toBeNull();
    expect(floorDistance(5, 0.7)).toBeNull();
    expect(floorDistance(0, -1)).toBeNull();
    const straight = spotEllipse(6, 30, -1);
    expect(straight.minor).toBeCloseTo(6 * Math.tan((15 * Math.PI) / 180));
    expect(straight.major).toBeCloseTo(straight.minor);
    const leaning = spotEllipse(6, 30, -0.5);
    expect(leaning.major).toBeCloseTo(leaning.minor * 2);
  });
});

describe('profile to scene fixture', () => {
  it('derives body, ranges and beam range, with defaults when the profile is silent', () => {
    const profile = {
      ...makeProfile(['Pan', 'Tilt', 'Dimmer', 'Zoom']),
      physical: { panRangeDeg: 360, beamAngleDeg: [8, 40] as [number, number] },
    };
    const fixture = makeFixture(profile, 3, {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 45 },
      invertPan: true,
    });
    const viz = toVizFixture(fixture, profile);
    expect(viz.kind).toBe('moving');
    expect(viz.ranges).toMatchObject({
      panRangeDeg: 360,
      tiltRangeDeg: 270,
      panKnown: true,
      tiltKnown: false,
    });
    expect(viz.beamRangeDeg).toEqual([8, 40]);
    expect(viz.aim.invertPan).toBe(true);
    expect(toVizFixture(fixture, undefined).kind).toBe('box');
    expect(
      toVizFixture(makeFixture(makeProfile(['Dimmer']), 1), makeProfile(['Dimmer'])).kind,
    ).toBe('par');
  });
});

describe('zoom and shutter from a preview', () => {
  const shutterChannel = {
    offset: 2,
    attribute: 'Shutter1',
    resolution: 8 as const,
    default: 0,
    capabilities: [
      { id: 'closed', name: 'Closed', kind: 'closed' as const, dmxFrom: 0, dmxTo: 9 },
      { id: 'open', name: 'Open', kind: 'open' as const, dmxFrom: 10, dmxTo: 99 },
      {
        id: 'strobe',
        name: 'Strobe',
        kind: 'strobe' as const,
        dmxFrom: 100,
        dmxTo: 200,
        physicalFrom: 1,
        physicalTo: 11,
        physicalUnit: 'Hz',
      },
    ],
  };
  const base = makeProfile(['Dimmer', 'Zoom', 'Shutter1']);
  const [baseMode] = base.modes;
  if (!baseMode) throw new Error('no mode');
  const profile = {
    ...base,
    modes: [
      {
        ...baseMode,
        channels: [
          { offset: 0, attribute: 'Dimmer', resolution: 8 as const, default: 0 },
          { offset: 1, attribute: 'Zoom', resolution: 8 as const, default: 0 },
          shutterChannel,
        ],
      },
    ],
  };
  const fixture = makeFixture(profile, 1);
  const enrich = makeVisualEnricher([fixture], new Map([[profile.id, profile]]));
  const visual = { fixtureId: fixture.id, intensity: 1, color: { r: 1, g: 1, b: 1 } };

  it('reads the Zoom slot value', () => {
    const [out] = enrich([visual], { [`${fixture.id}/Zoom`]: 0.8 });
    expect(out?.zoom).toBe(0.8);
    expect(lookOf(out ?? visual).zoom).toBe(0.8);
    expect(lookOf(visual).zoom).toBeNull();
  });

  it('interprets the shutter capabilities: closed, open and strobe in Hz', () => {
    const channel = shutterChannel;
    expect(shutterState(channel, 0)).toEqual({ closed: true, strobeHz: 0 });
    expect(shutterState(channel, 50 / 255)).toBeNull();
    expect(shutterState(channel, 150 / 255)).toMatchObject({ closed: false });
    expect(shutterState(channel, 150 / 255)?.strobeHz).toBeCloseTo(6, 0);
    const [closed] = enrich([visual], { [`${fixture.id}/Shutter1`]: 0 });
    expect(lookOf(closed ?? visual).shutterClosed).toBe(true);
    const [strobing] = enrich([visual], { [`${fixture.id}/Shutter1`]: 200 / 255 });
    expect(lookOf(strobing ?? visual).strobeHz).toBeCloseTo(11, 0);
  });

  it('leaves visuals with nothing to add untouched', () => {
    const other = { fixtureId: newId<FixtureId>(), intensity: 1, color: { r: 1, g: 1, b: 1 } };
    const [out] = enrich([other], {});
    expect(out).toBe(other);
  });
});

describe('camera presets and framing', () => {
  const stage = stagePoints({ widthM: 20, depthM: 12 });

  it('FOH looks upstage from the house; top looks down; side views sit on the +x / -x side', () => {
    const foh = presetCamera('foh', stage, 1.6);
    // three axes: the house is +z, upstage -z.
    expect(foh.position[2]).toBeGreaterThan(foh.target[2]);
    expect(foh.position[1]).toBeGreaterThan(0);
    const top = presetCamera('top', stage, 1.6);
    expect(top.position[1]).toBeGreaterThan(10);
    expect(top.target[1]).toBe(0);
    expect(Math.abs(top.position[0] - top.target[0])).toBeLessThan(1e-9);
    const left = presetCamera('stageLeft', stage, 1.6);
    const right = presetCamera('stageRight', stage, 1.6);
    expect(left.position[0]).toBeGreaterThan(10);
    expect(right.position[0]).toBeLessThan(-10);
  });

  it('backs off for a narrow view', () => {
    expect(presetCamera('foh', stage, 0.6).position[2]).toBeGreaterThan(
      presetCamera('foh', stage, 2.4).position[2],
    );
    expect(fitDistance(10, 5, 45, 0.5)).toBeGreaterThan(fitDistance(10, 5, 45, 2));
  });

  it('frames a sphere along the current line of sight', () => {
    const framed = frameSphere({ position: [0, 5, 20], target: [0, 0, 0] }, [3, 2, 1], 4, 1.6);
    expect(framed.target).toEqual([3, 2, 1]);
    const dx = framed.position[0] - 3;
    const dy = framed.position[1] - 2;
    const dz = framed.position[2] - 1;
    // Same direction as before (0, 5, 20) normalized.
    expect(dx).toBeCloseTo(0);
    expect(dy / dz).toBeCloseTo(0.25);
  });

  it('computes bounds and parses saved cameras', () => {
    const b = boundsOf([
      { x: -2, y: 0, z: 1 },
      { x: 4, y: 6, z: 5 },
    ]);
    expect(b?.center).toEqual([1, 3, 3]);
    expect(boundsOf([])).toBeNull();
    expect(parseCameraState({ position: [1, 2, 3], target: [0, 0, 0] })).toEqual({
      position: [1, 2, 3],
      target: [0, 0, 0],
    });
    expect(parseCameraState({ position: [1, 2], target: [0, 0, 0] })).toBeNull();
    expect(parseCameraState(null)).toBeNull();
    expect(parseCameraState({ position: [1, 'x', 3], target: [0, 0, 0] })).toBeNull();
  });
});

describe('preferences per panel instance', () => {
  afterEach(() => window.localStorage.clear());

  it('round-trips per panel id and survives corrupt or blocked storage', () => {
    expect(loadPrefs('a')).toEqual(DEFAULT_PREFS);
    savePrefs('a', {
      labels: false,
      beams: true,
      quality: 'low',
      camera: { position: [1, 2, 3], target: [4, 5, 6] },
    });
    expect(loadPrefs('a')).toEqual({
      labels: false,
      beams: true,
      quality: 'low',
      camera: { position: [1, 2, 3], target: [4, 5, 6] },
    });
    expect(loadPrefs('b')).toEqual(DEFAULT_PREFS);
    window.localStorage.setItem('beacon.visualizer3d.c', '{not json');
    expect(loadPrefs('c')).toEqual(DEFAULT_PREFS);
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      expect(loadPrefs('a')).toEqual(DEFAULT_PREFS);
    } finally {
      blocked.mockRestore();
    }
  });
});
