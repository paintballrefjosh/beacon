import { fanAngles, fanColors, fanValues } from '@beacon/core';
import type {
  AttributeValue,
  ColorIntent,
  Fixture,
  FixtureProfile,
  FixtureValues,
  FanShape,
} from '@beacon/core';
import type { ProgrammerLayout } from './programmer-model.js';

/**
 * Fan (SPEC §10.2): the Fan dialog's model. It works out which attributes a selection can be
 * fanned on and turns the dialog's settings into per-fixture values; the spreading itself is
 * the pure maths of `@beacon/core` (`program/fan.ts`).
 *
 *  - **Intensity** (`Dimmer`) and any other continuous attribute the fixtures share (Zoom,
 *    Iris, CTO, ...) are fanned as a percent of the channel.
 *  - **Pan / Tilt** are fanned as an angle from the center of travel when every fixture's
 *    profile states the travel (`physical.panRangeDeg`, `tiltRangeDeg`), so 90 degrees is the
 *    same direction on a 540 and on a 270 degree head; otherwise as a percent of the travel.
 *  - **Color** is fanned as a color intent, blended in linear light.
 *
 * Fixtures that do not have the attribute are left out; the fan is spread over those that do,
 * in selection order.
 */

export type FanKind = 'level' | 'angle' | 'color';

export interface FanAttribute {
  /** Unique in the list: `Dimmer`, `Pan`, `Tilt`, `Color`, or the attribute name. */
  id: string;
  /** The key the values are stored under (`Color` for a color intent). */
  key: string;
  kind: FanKind;
  /** The attribute has a translated name (`intensity`, `pan`, `tilt`, `color`) or a plain one. */
  name: { kind: 'translated'; id: 'intensity' | 'pan' | 'tilt' | 'color' } | { text: string };
  /** The fixtures that have it, in selection order. */
  fixtureIds: string[];
  /** For `angle`: each fixture's travel in degrees (same order as `fixtureIds`). */
  rangesDeg?: number[];
}

type Axis = 'Pan' | 'Tilt';
const RANGE_OF: Readonly<Record<Axis, 'panRangeDeg' | 'tiltRangeDeg'>> = {
  Pan: 'panRangeDeg',
  Tilt: 'tiltRangeDeg',
};

function axisAttribute(
  axis: Axis,
  fixtureIds: readonly string[],
  fixtureById: ReadonlyMap<string, Fixture>,
  profileById: ReadonlyMap<string, FixtureProfile>,
): FanAttribute | null {
  if (fixtureIds.length < 2) return null;
  const ranges = fixtureIds.map((id) => {
    const fixture = fixtureById.get(id);
    const profile = fixture ? profileById.get(fixture.profileId) : undefined;
    return profile?.physical?.[RANGE_OF[axis]];
  });
  const known = ranges.every((r): r is number => typeof r === 'number' && r > 0);
  return {
    id: axis,
    key: axis,
    kind: known ? 'angle' : 'level',
    name: { kind: 'translated', id: axis === 'Pan' ? 'pan' : 'tilt' },
    fixtureIds: [...fixtureIds],
    ...(known ? { rangesDeg: ranges as number[] } : {}),
  };
}

/**
 * What the selection can be fanned on (only attributes with two or more fixtures), in the order
 * of the Fixture Controls sections: intensity, color, position, beam. Channels that are
 * capability slots only (a gobo or color wheel's slots) are left out: they are not a range.
 * Control channels (reset, lamp) are never offered.
 */
export function fanAttributes(
  layout: ProgrammerLayout,
  fixtureById: ReadonlyMap<string, Fixture>,
  profileById: ReadonlyMap<string, FixtureProfile>,
): FanAttribute[] {
  const out: FanAttribute[] = [];
  if (layout.intensity && layout.intensity.fixtureIds.length >= 2) {
    out.push({
      id: 'Dimmer',
      key: 'Dimmer',
      kind: 'level',
      name: { kind: 'translated', id: 'intensity' },
      fixtureIds: layout.intensity.fixtureIds,
    });
  }
  const color = layout.color;
  if (
    color &&
    (color.rgb || color.cmy || color.white || color.wheels.length > 0) &&
    color.fixtureIds.length >= 2
  ) {
    out.push({
      id: 'Color',
      key: 'Color',
      kind: 'color',
      name: { kind: 'translated', id: 'color' },
      fixtureIds: color.fixtureIds,
    });
  }
  const generic = (control: ProgrammerLayout['beam'][number]): FanAttribute | null => {
    const discrete =
      control.capabilities.length > 0 && control.capabilities.every((c) => c.dmxTo <= c.dmxFrom);
    if (discrete || control.fixtureIds.length < 2) return null;
    return {
      id: control.attribute,
      key: control.attribute,
      kind: 'level',
      name: {
        text:
          control.label === control.attribute
            ? control.attribute
            : `${control.label} (${control.attribute})`,
      },
      fixtureIds: control.fixtureIds,
    };
  };
  const colorExtras = color?.extras ?? [];
  for (const control of colorExtras) {
    const attribute = generic(control);
    if (attribute) out.push(attribute);
  }
  if (layout.position) {
    for (const axis of ['Pan', 'Tilt'] as const) {
      const ids = layout.position[axis === 'Pan' ? 'pan' : 'tilt'];
      const attribute = axisAttribute(axis, ids, fixtureById, profileById);
      if (attribute) out.push(attribute);
    }
    for (const control of layout.position.extras) {
      const attribute = generic(control);
      if (attribute) out.push(attribute);
    }
  }
  for (const control of layout.beam) {
    const attribute = generic(control);
    if (attribute) out.push(attribute);
  }
  return out;
}

/** What the dialog asks for. Numbers are percent, or degrees from center for `angle`. */
export interface FanSettings {
  shape: FanShape;
  from: number;
  to: number;
  fromColor: ColorIntent;
  toColor: ColorIntent;
}

/** One fixture's share of the fan: the value to store and what to show for it. */
export interface FanRow {
  fixtureId: string;
  value: AttributeValue;
  /** 0..1 raw level (for a bar); for a color, the color's brightness is not used. */
  level: number;
  /** The angle from center, for `angle`. */
  degrees?: number;
  color?: ColorIntent;
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/** The values a fan writes, per fixture, in selection order. */
export function fanRows(attribute: FanAttribute, settings: FanSettings): FanRow[] {
  const ids = attribute.fixtureIds;
  if (attribute.kind === 'color') {
    return fanColors(settings.fromColor, settings.toColor, ids.length, settings.shape).map(
      (color, index) => ({
        fixtureId: ids[index] as string,
        value: { kind: 'color', color },
        level: Math.max(color.r, color.g, color.b),
        color,
      }),
    );
  }
  if (attribute.kind === 'angle') {
    const ranges = attribute.rangesDeg ?? ids.map(() => 1);
    return fanAngles(settings.from, settings.to, ranges, settings.shape).map((angle, index) => ({
      fixtureId: ids[index] as string,
      value: { kind: 'raw', value: angle.raw },
      level: angle.raw,
      degrees: angle.degrees,
    }));
  }
  return fanValues(settings.from, settings.to, ids.length, settings.shape).map((percent, index) => {
    const raw = clamp01(percent / 100);
    return { fixtureId: ids[index] as string, value: { kind: 'raw', value: raw }, level: raw };
  });
}

/** The rows as the `values` of `programmer.setValues` / `cue.pasteValues`. */
export function fanFixtureValues(attribute: FanAttribute, rows: readonly FanRow[]): FixtureValues {
  const values: Record<string, Record<string, AttributeValue>> = {};
  for (const row of rows) values[row.fixtureId] = { [attribute.key]: row.value };
  return values as FixtureValues;
}

/** Where the dialog starts: a sensible From and To for the attribute. */
export function fanDefaults(attribute: FanAttribute): Pick<FanSettings, 'from' | 'to'> {
  if (attribute.kind === 'angle') {
    const smallest = Math.min(...(attribute.rangesDeg ?? [180]));
    const reach = Math.min(90, Math.floor(smallest / 2));
    return { from: -reach, to: reach };
  }
  return { from: 0, to: 100 };
}

/** The limits of From and To for the attribute's unit. */
export function fanLimits(attribute: FanAttribute): { min: number; max: number } {
  if (attribute.kind === 'angle') {
    const widest = Math.max(...(attribute.rangesDeg ?? [0]));
    return { min: -widest / 2, max: widest / 2 };
  }
  return { min: 0, max: 100 };
}
