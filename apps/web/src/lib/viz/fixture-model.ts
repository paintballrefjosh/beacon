import type { Fixture, FixtureId, FixtureProfile } from '@beacon/core';
import { glyphFor } from '../plan/glyph.js';
import { aimConfigOf, aimRangesOf } from './aim.js';
import type { AimConfig, AimRanges } from './aim.js';
import { fixtureRotation } from './coords.js';
import type { Mat3 } from './coords.js';

/** The body the 3D view draws for a fixture. `box` is the fallback (profile unknown). */
export type VizKind = 'moving' | 'par' | 'bar' | 'box';

/** A gobo wheel slot as the scene needs it: its name and the picture's resource name, if any. */
export interface VizWheelSlot {
  name: string;
  /** Name among the profile's stored resources (`profileResourceUrl(profileId, image)`). */
  image?: string;
}

/**
 * Everything the 3D scene needs to know about one fixture, derived once from the patched
 * fixture and its profile (not per frame). A plain object so the scene can be tested without
 * the rest of the app.
 */
export interface VizFixture {
  id: FixtureId;
  number: number;
  name: string;
  kind: VizKind;
  /** Body length in meters (diameter for round bodies). */
  sizeM: number;
  /** Body width in meters (bars). */
  widthM: number;
  /** Venue meters. */
  position: { x: number; y: number; z: number };
  /** Degrees, see `coords.ts`. */
  rotation: { x: number; y: number; z: number };
  /** `fixtureRotation(rotation)`, cached. */
  matrix: Mat3;
  aim: AimConfig;
  ranges: AimRanges;
  /** `physical.beamAngleDeg` (`[narrow, wide]`), `null` when the profile does not state it. */
  beamRangeDeg: readonly [number, number] | null;
  profileId: string;
  /** The slots of the profile's non-colour wheels by wheel id (gobo lookup for `look.gobo`). */
  wheels: ReadonlyMap<string, readonly VizWheelSlot[]>;
  /** Stable text of `wheels`, to compare fixtures cheaply. */
  wheelsKey: string;
}

export function toVizFixture(fixture: Fixture, profile: FixtureProfile | undefined): VizFixture {
  let kind: VizKind = 'box';
  let sizeM = 0.3;
  let widthM = 0.3;
  if (profile) {
    const glyph = glyphFor(fixture, profile);
    kind = glyph.kind;
    sizeM = glyph.sizeM;
    widthM = glyph.widthM;
  }
  const beam = profile?.physical?.beamAngleDeg;
  const wheels = new Map<string, VizWheelSlot[]>();
  for (const wheel of profile?.wheels ?? []) {
    if (wheel.kind === 'color') continue;
    wheels.set(
      wheel.id,
      wheel.slots.map((slot) =>
        slot.image ? { name: slot.name, image: slot.image } : { name: slot.name },
      ),
    );
  }
  return {
    id: fixture.id,
    number: fixture.number,
    name: fixture.name,
    kind,
    sizeM,
    widthM,
    position: { ...fixture.position },
    rotation: { ...fixture.rotation },
    matrix: fixtureRotation(fixture.rotation),
    aim: aimConfigOf(fixture),
    ranges: aimRangesOf(profile),
    beamRangeDeg: beam ? [beam[0], beam[1]] : null,
    profileId: fixture.profileId,
    wheels,
    wheelsKey: JSON.stringify([...wheels]),
  };
}

/** Same body and placement: nothing in the scene needs rebuilding or moving. */
export function sameVizFixture(a: VizFixture, b: VizFixture): boolean {
  return (
    a.id === b.id &&
    a.number === b.number &&
    a.kind === b.kind &&
    a.sizeM === b.sizeM &&
    a.widthM === b.widthM &&
    a.position.x === b.position.x &&
    a.position.y === b.position.y &&
    a.position.z === b.position.z &&
    a.rotation.x === b.rotation.x &&
    a.rotation.y === b.rotation.y &&
    a.rotation.z === b.rotation.z &&
    a.aim.invertPan === b.aim.invertPan &&
    a.aim.invertTilt === b.aim.invertTilt &&
    a.aim.swapPanTilt === b.aim.swapPanTilt &&
    a.aim.panOffsetDeg === b.aim.panOffsetDeg &&
    a.aim.tiltOffsetDeg === b.aim.tiltOffsetDeg &&
    a.ranges.panRangeDeg === b.ranges.panRangeDeg &&
    a.ranges.tiltRangeDeg === b.ranges.tiltRangeDeg &&
    a.beamRangeDeg?.[0] === b.beamRangeDeg?.[0] &&
    a.beamRangeDeg?.[1] === b.beamRangeDeg?.[1] &&
    a.profileId === b.profileId &&
    a.wheelsKey === b.wheelsKey
  );
}
