import { parseAttributeKey } from '../attributes.js';
import type {
  AttributeValue,
  AttributeValues,
  CapabilityKind,
  ChannelDef,
  ColorTolerance,
  Fixture,
  FixtureProfile,
  LimitColor,
  LimitFunction,
} from '../schemas/index.js';
import {
  NO_COLOR_MODEL,
  buildColorModel,
  hexToLinear,
  linearRgbToLab,
  resolveColorChannels,
  srgbToLinear,
} from './color.js';
import type { FixtureColorModel } from './color.js';
import { colorOfAttributeValues, wheelColorsOfModel } from './visual.js';

/**
 * What limits need to know about fixtures (docs/design/limits.md §3.2): the level or function a
 * value stands for, and the color a fixture's values make.
 */

export interface FixtureFunction {
  attribute: string;
  name: string;
  kind: CapabilityKind;
}

/** How values of the rig's fixtures read. */
export interface LimitRig {
  /** A capability's level, 0..1 (`undefined`: not known). */
  levelOf(
    fixtureId: string,
    key: string,
    value: Extract<AttributeValue, { kind: 'capability' }>,
  ): number | undefined;
  /** The function a value selects on a channel, if the channel has named functions. */
  functionOf(fixtureId: string, key: string, value: AttributeValue): FixtureFunction | undefined;
  colorModel(fixtureId: string): FixtureColorModel;
}

export function buildLimitRig(
  fixture: (id: string) => Pick<Fixture, 'profileId' | 'modeId'> | undefined,
  profile: (id: string) => FixtureProfile | undefined,
): LimitRig {
  interface Mode {
    channels: ReadonlyMap<string, ChannelDef>;
    colors: FixtureColorModel;
  }
  const modes = new Map<string, Mode | null>();
  const known = new Map<string, Mode | null>();
  const modeOf = (fixtureId: string): Mode | null => {
    let mode = known.get(fixtureId);
    if (mode === undefined) known.set(fixtureId, (mode = readMode(fixtureId)));
    return mode;
  };
  const readMode = (fixtureId: string): Mode | null => {
    const f = fixture(fixtureId);
    if (!f) return null;
    const id = `${f.profileId}|${f.modeId}`;
    const read = modes.get(id);
    if (read !== undefined) return read;
    const p = profile(f.profileId);
    const mode = p?.modes.find((m) => m.id === f.modeId);
    let made: Mode | null = null;
    if (p && mode) {
      const channels = new Map<string, ChannelDef>();
      for (const channel of mode.channels) {
        const { attribute } = channel;
        if (channel.cell !== undefined) channels.set(`${attribute}.${channel.cell}`, channel);
        // A key without a cell means every cell: the first one speaks for them.
        if (channel.cell === undefined || !channels.has(attribute)) {
          channels.set(attribute, channel);
        }
      }
      made = { channels, colors: buildColorModel(p, mode.channels) };
    }
    modes.set(id, made);
    return made;
  };
  // Read once each: the caller makes a new one when the rig changes.
  return {
    levelOf(fixtureId, key, value) {
      const channel = modeOf(fixtureId)?.channels.get(key);
      const cap = channel?.capabilities?.find((c) => c.id === value.id);
      if (!channel || !cap) return undefined;
      const dmx = cap.dmxFrom + (value.value ?? 0.5) * (cap.dmxTo - cap.dmxFrom);
      return Math.min(1, Math.max(0, dmx / (2 ** channel.resolution - 1)));
    },
    functionOf(fixtureId, key, value) {
      if (value.kind !== 'raw' && value.kind !== 'capability') return undefined;
      const channel = modeOf(fixtureId)?.channels.get(key);
      if (!channel) return undefined;
      const { attribute } = parseAttributeKey(key);
      const caps = channel.capabilities ?? [];
      if (value.kind === 'raw' && caps.length === 0) {
        // A strobe channel without named functions strobes as soon as it is up.
        return attribute.includes('Strobe') && value.value > 0
          ? { attribute, name: attribute, kind: 'strobe' }
          : undefined;
      }
      const dmx =
        value.kind === 'raw' ? Math.round(value.value * (2 ** channel.resolution - 1)) : 0;
      const cap = caps.find((c) =>
        value.kind === 'capability' ? c.id === value.id : dmx >= c.dmxFrom && dmx <= c.dmxTo,
      );
      return cap && { attribute, name: cap.name, kind: cap.kind };
    },
    colorModel: (fixtureId) => modeOf(fixtureId)?.colors ?? NO_COLOR_MODEL,
  };
}

/** Is a function one of these? */
export const isForbidden = (found: FixtureFunction, forbidden: readonly LimitFunction[]): boolean =>
  forbidden.some((f) =>
    'kind' in f ? f.kind === found.kind : f.attribute === found.attribute && f.name === found.name,
  );

type Rgb = readonly [number, number, number];

/** The color of one cell (`undefined`: the fixture as a whole). */
export interface CellColor {
  cell: number | undefined;
  /** Linear, with its strongest part at 1: limits do not look at how bright a color is. */
  rgb: Rgb;
  /** How strong its strongest part is. */
  level: number;
}

/** Below this a color gives no light to speak of, so it is not a color. */
const DARK = 0.02;
/** Emitters add up past 1 where a preview clips: mixed this much darker, they keep their hue. */
const HEADROOM = 16;

/** The colors a fixture's values make, per cell. Cells without a color or light are left out. */
export function colorsOfValues(
  fixtureId: string,
  values: AttributeValues,
  rig: LimitRig,
): CellColor[] {
  const model = rig.colorModel(fixtureId);
  if (model.cells.length === 0) return [];
  const levels: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value.kind === 'color') {
      Object.assign(levels, resolveColorChannels(value.color, model, parseAttributeKey(key).cell));
    }
  }
  for (const [key, value] of Object.entries(values)) {
    const level =
      value.kind === 'raw'
        ? value.value
        : value.kind === 'capability'
          ? rig.levelOf(fixtureId, key, value)
          : undefined;
    if (level !== undefined) levels[key] = level;
  }
  const cells = new Map<number | undefined, Record<string, number>>();
  for (const [key, level] of Object.entries(levels)) {
    const { attribute, cell } = parseAttributeKey(key);
    const own = cells.get(cell) ?? {};
    own[key] = attribute.startsWith('ColorAdd_') ? level / HEADROOM : level;
    cells.set(cell, own);
  }
  const wheels = wheelColorsOfModel(model);
  const out: CellColor[] = [];
  for (const [cell, own] of cells) {
    const mixed = colorOfAttributeValues(own, wheels);
    if (!mixed) continue;
    const rgb = [mixed.r, mixed.g, mixed.b].map(srgbToLinear) as [number, number, number];
    const top = Math.max(...rgb);
    const additive = Object.keys(own).some((key) => key.startsWith('ColorAdd_'));
    const level = additive ? top * HEADROOM : top;
    if (level < DARK) continue;
    out.push({ cell, rgb: [rgb[0] / top, rgb[1] / top, rgb[2] / top], level: Math.min(1, level) });
  }
  return out;
}

/** The largest difference (ΔE76, at full brightness) that still counts as the same color. */
const TOLERANCE: Readonly<Record<ColorTolerance, number>> = { exact: 4, close: 14, loose: 30 };

const difference = (a: Rgb, b: Rgb): number => {
  const [l1, a1, b1] = linearRgbToLab(...a);
  const [l2, a2, b2] = linearRgbToLab(...b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
};

const atFull = (hex: string): Rgb => {
  const rgb = hexToLinear(hex);
  const top = Math.max(...rgb);
  return top === 0 ? rgb : [rgb[0] / top, rgb[1] / top, rgb[2] / top];
};

interface ColorRule {
  allowed: readonly LimitColor[];
  tolerance: ColorTolerance;
}

/** The channel values that give a color on one cell of a fixture. */
export function channelsForColor(
  hex: string,
  level: number,
  model: FixtureColorModel,
  cell: number | undefined,
  whiteBoost = false,
): Record<string, number> {
  const [r, g, b] = atFull(hex);
  const made = resolveColorChannels(
    { r: r * level, g: g * level, b: b * level, whiteBoost },
    model,
    cell,
  );
  return Object.fromEntries(
    Object.entries(made).map(([key, value]) => [key, Math.round(value * 1e6) / 1e6]),
  );
}

/** May a fixture show this color? */
export function isAllowedColor(
  rule: ColorRule,
  color: CellColor,
  fixtureId: string,
  rig: LimitRig,
): boolean {
  const tolerance = TOLERANCE[rule.tolerance];
  if (rule.allowed.some((c) => difference(atFull(c.hex), color.rgb) <= tolerance)) return true;
  // What this fixture makes of an allowed color is allowed too: a color wheel has only so many.
  const model = rig.colorModel(fixtureId);
  return rule.allowed.some((c) => {
    const made = channelsForColor(c.hex, 1, model, color.cell);
    const values = Object.fromEntries(
      Object.entries(made).map(([key, value]) => [key, { kind: 'raw' as const, value }]),
    );
    return colorsOfValues(fixtureId, values, rig).some(
      (own) =>
        (color.cell === undefined || own.cell === color.cell) &&
        difference(own.rgb, color.rgb) <= TOLERANCE.exact,
    );
  });
}

/** Do two rules have a color that suits both? */
export const colorsMeet = (a: ColorRule, b: ColorRule): boolean => {
  const inside = (rule: ColorRule) => (c: LimitColor) =>
    rule.allowed.some(
      (own) => difference(atFull(own.hex), atFull(c.hex)) <= TOLERANCE[rule.tolerance],
    );
  return a.allowed.some(inside(b)) || b.allowed.some(inside(a));
};

/** The allowed color nearest to `color` that suits every rule, or `null`. */
export function nearestAllowed(rules: readonly ColorRule[], color: CellColor): LimitColor | null {
  const suitable = rules
    .flatMap((rule) => rule.allowed)
    .filter((c) => rules.every((rule) => colorsMeet({ allowed: [c], tolerance: 'exact' }, rule)))
    .map((c) => ({ c, d: difference(atFull(c.hex), color.rgb) }))
    .sort((a, b) => a.d - b.d);
  return suitable[0]?.c ?? null;
}

export const hexOf = (color: CellColor): string =>
  `#${color.rgb
    .map((v) => {
      const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
      return Math.round(Math.min(1, Math.max(0, s)) * 255)
        .toString(16)
        .padStart(2, '0');
    })
    .join('')}`;

/** May a fixture be set to a color as the pickers do it, under all of these rules? */
export function allowsColor(
  rules: readonly ColorRule[],
  hex: string,
  fixtureId: string,
  rig: LimitRig,
): boolean {
  if (rules.length === 0) return true;
  const values = Object.fromEntries(
    Object.entries(channelsForColor(hex, 1, rig.colorModel(fixtureId), undefined)).map(
      ([key, value]) => [key, { kind: 'raw' as const, value }],
    ),
  );
  return colorsOfValues(fixtureId, values, rig).every((color) =>
    rules.every((rule) => isAllowedColor(rule, color, fixtureId, rig)),
  );
}
