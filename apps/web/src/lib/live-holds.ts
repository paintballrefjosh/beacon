import { ATTRIBUTE_CATEGORIES, attributeCategory, parseAttributeKey } from '@beacon/core';
import type { FixtureValues } from '@beacon/core';

/**
 * What Live (the caller's programmer buffer) is holding, for the warnings that tell someone
 * that a value they are setting somewhere else (a cue) will not show, because Live has priority
 * over cues. Pure helpers over the buffer's values, which the client already has.
 */

/** The kinds of value the warning names, in the order it names them. */
export const HOLD_GROUPS = ['intensity', 'color', 'position', 'beam', 'control'] as const;
export type HoldGroup = (typeof HOLD_GROUPS)[number];

const GROUP_OF_CATEGORY: Readonly<Record<string, HoldGroup>> = {
  Intensity: 'intensity',
  Color: 'color',
  Position: 'position',
  Beam: 'beam',
  Control: 'control',
};

/** Which kind of value an attribute is: `Dimmer` is intensity, `ColorAdd_R` color, and so on. */
export function holdGroupOf(attribute: string): HoldGroup {
  // A preset the programmer holds by reference is keyed `Preset_<category>`.
  const preset = /^Preset_(.+)$/.exec(attribute)?.[1];
  const category =
    preset && (ATTRIBUTE_CATEGORIES as readonly string[]).includes(preset)
      ? preset
      : attributeCategory(attribute);
  return GROUP_OF_CATEGORY[category] ?? 'control';
}

/** The fixtures that hold at least one value in `values`. */
export function liveHeldIds(values: FixtureValues | undefined): Set<string> {
  const out = new Set<string>();
  if (!values) return out;
  for (const [id, own] of Object.entries(values as Record<string, object | undefined>)) {
    if (own && Object.keys(own).length > 0) out.add(id);
  }
  return out;
}

export interface LiveHolds {
  /** The selected fixtures Live holds something on, in selection order. */
  fixtureIds: string[];
  /** The attributes (cells folded) Live holds on them: what a release takes back. */
  attributes: string[];
  /** Those attributes as kinds of value, in a fixed order. */
  groups: HoldGroup[];
}

/** What Live holds on the selected fixtures. */
export function liveHolds(
  values: FixtureValues | undefined,
  selection: readonly string[],
): LiveHolds {
  const fixtureIds: string[] = [];
  const attributes = new Set<string>();
  const byId = (values ?? {}) as Record<string, Record<string, unknown> | undefined>;
  for (const id of selection) {
    const own = byId[id];
    const keys = own ? Object.keys(own) : [];
    if (keys.length === 0) continue;
    fixtureIds.push(id);
    for (const key of keys) attributes.add(parseAttributeKey(key).attribute);
  }
  const names = [...attributes];
  const present = new Set(names.map(holdGroupOf));
  return {
    fixtureIds,
    attributes: names,
    groups: HOLD_GROUPS.filter((group) => present.has(group)),
  };
}
