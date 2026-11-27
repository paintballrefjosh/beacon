import { attributeCategory, buildColorModel, formatAttributeKey } from '@beacon/core';
import type {
  AttributeValues,
  ChannelDef,
  ColorIntent,
  FixtureProfile,
  FixtureValues,
} from '@beacon/core';

/**
 * Home (the right-click menu's **Home ▸**): send the chosen kinds of values of the selected
 * fixtures back to where their profile says they start, as real values stored in the edit
 * target (a cue, or Live).
 *
 *  - **Intensity, Position, Beam:** every channel of that category gets its profile default
 *    (`ChannelDef.default`) as a raw value: dimmer at its default (0 on nearly every fixture),
 *    pan and tilt where the profile parks them, gobo / zoom / iris / shutter as the profile
 *    leaves them. A multi-cell fixture whose cells share a default gets one bare key per
 *    attribute; a cell with another default gets its own `Attribute.cell` key.
 *  - **Color:** an open white **color intent**, not the emitters' raw defaults. The raw default
 *    of every additive emitter is 0, which is black, not "home"; a CMY fixture's 0 is open but a
 *    wheel's 0 is only open by luck of the profile. A color intent is resolved by the color
 *    engine for each fixture (RGB, RGBW, amber / lime, CMY, color wheel to the open slot) and,
 *    when merged, it replaces any explicit color channels (CTO, tint, wheel positions and so on)
 *    of the same fixture, so one value is the whole color home.
 *  - Control channels (reset, lamp, fan, macros) are never touched: Home must not strike a lamp
 *    or reset a head.
 */

export const HOME_FAMILIES = ['intensity', 'color', 'position', 'beam'] as const;
export type HomeFamily = (typeof HOME_FAMILIES)[number];

/**
 * Open white: neutral white with `whiteBoost`, so a fixture with a white emitter uses it (what
 * Highlight lights as well) and the others get the same white from their RGB / CMY / wheel.
 */
export const HOME_COLOR: ColorIntent = { r: 1, g: 1, b: 1, whiteBoost: true };

const CATEGORY_OF_FAMILY: Readonly<Record<Exclude<HomeFamily, 'color'>, string>> = {
  intensity: 'Intensity',
  position: 'Position',
  beam: 'Beam',
};

/** The default of each attribute of `category` in a mode's channels, as stored value keys. */
function defaultsOf(channels: readonly ChannelDef[], category: string): AttributeValues {
  const byAttribute = new Map<string, ChannelDef[]>();
  for (const channel of channels) {
    if (attributeCategory(channel.attribute) !== category) continue;
    const list = byAttribute.get(channel.attribute);
    if (list) list.push(channel);
    else byAttribute.set(channel.attribute, [channel]);
  }
  const out: AttributeValues = {};
  for (const [attribute, list] of byAttribute) {
    const first = list[0] as ChannelDef;
    const same = list.every((c) => c.default === first.default);
    if (same) {
      out[attribute] = { kind: 'raw', value: first.default };
      continue;
    }
    // Cells that disagree each get their own value; a channel without a cell keeps the bare key.
    for (const channel of list) {
      out[formatAttributeKey(attribute, channel.cell)] = { kind: 'raw', value: channel.default };
    }
  }
  return out;
}

export interface HomeInput {
  /** The fixtures to send home, in selection order. */
  fixtureIds: readonly string[];
  /** A fixture's profile and mode; `undefined` for one that is gone. */
  fixtureOf: (fixtureId: string) => { profile: FixtureProfile; modeId: string } | undefined;
  families: readonly HomeFamily[];
}

/**
 * The values that send the chosen families home, per fixture. Fixtures with nothing to set
 * (no channel of those families, or an unknown fixture) are left out of the result.
 */
export function homeValues(input: HomeInput): FixtureValues {
  const out: Record<string, AttributeValues> = {};
  const wanted = new Set(input.families);
  for (const fixtureId of input.fixtureIds) {
    const found = input.fixtureOf(fixtureId);
    if (!found) continue;
    const mode = found.profile.modes.find((m) => m.id === found.modeId);
    if (!mode) continue;
    const values: AttributeValues = {};
    for (const family of ['intensity', 'position', 'beam'] as const) {
      if (wanted.has(family))
        Object.assign(values, defaultsOf(mode.channels, CATEGORY_OF_FAMILY[family]));
    }
    if (wanted.has('color') && buildColorModel(found.profile, mode.channels).cells.length > 0) {
      values['Color'] = { kind: 'color', color: { ...HOME_COLOR } };
    }
    if (Object.keys(values).length > 0) out[fixtureId] = values;
  }
  return out;
}

/**
 * The attribute keys held by `fixtureIds` in `values`, folded to what `cue.setValues` releases
 * (the key as stored: a bare name takes every cell, `Name.N` one cell). Used by Release.
 */
export function heldKeys(
  values: Readonly<FixtureValues> | undefined,
  fixtureIds: readonly string[],
): string[] {
  const held = (values ?? {}) as Record<string, AttributeValues | undefined>;
  const keys = new Set<string>();
  for (const id of fixtureIds) for (const key of Object.keys(held[id] ?? {})) keys.add(key);
  return [...keys];
}
