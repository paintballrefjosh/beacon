import { formatAttributeKey } from '../attributes.js';
import type { ChannelDef, ColorIntent, FixtureProfile } from '../schemas/index.js';

/**
 * The color engine (SPEC §4.5). Pure functions that turn a {@link ColorIntent} (linear RGB
 * plus a white-boost flag) into attribute values for one fixture, based on a
 * {@link FixtureColorModel} derived from the fixture's channels.
 *
 * Model selection, per cell (first match wins):
 *
 * 1. **Additive emitters** (`ColorAdd_*`, needs at least one of R/G/B): RGB, RGBW, RGBA,
 *    RGBAW, RGBAL+UV and white-pair (WW/CW) variants.
 * 2. **CMY** (`ColorSub_C/M/Y`): `C = 1 - r`, `M = 1 - g`, `Y = 1 - b` (whiteBoost ignored).
 * 3. **Color wheel** (`Color1`, else the first `ColorN` with colored slots): the slot whose
 *    hex color is nearest the intent in CIE L*a*b* (ΔE76); the value is the slot's capability
 *    DMX range midpoint, normalized. `whiteBoost` is ignored.
 * 4. Otherwise (plain dimmers, single-color fixtures): no color support, nothing is output.
 *
 * Emitter rules (all on linear values, residuals never go negative):
 * - **White** (`ColorAdd_W`, or `WW`+`CW` when there is no plain `W`): only when
 *   `whiteBoost`. `w = min(r, g, b)`, subtracted from r/g/b (extraction), so hue and
 *   saturation are preserved and neutral colors move onto the white emitter. Without
 *   `whiteBoost` the white emitters get 0.
 * - **Amber** (`ColorAdd_A`, modelled as RGB (1, 0.5, 0), or else `ColorAdd_RY`, modelled as
 *   (1, 0.25, 0)) is extracted when `r > g`: `a = min(r, g / k)` with k its green share.
 *   **Lime** (`ColorAdd_L`, (0.5, 1, 0), or else `ColorAdd_GY`, (0.6, 1, 0)) when `g > r`:
 *   `l = min(g, r / k)` with k its red share. Both apply regardless of `whiteBoost` (they
 *   extend gamut rather than change appearance) and run after white extraction. The models are
 *   the 2D plan's primaries. Best effort: real emitter chromaticity is not used yet.
 * - **UV** (`ColorAdd_UV`) is output as 0: a color intent has no UV component.
 */

/** Conventional attribute key under which a color intent is stored in cue/preset values. */
export const COLOR_ATTRIBUTE = 'Color';

export interface ColorWheelEntry {
  /** Normalized channel value to select this slot (capability range midpoint). */
  value: number;
  /** L*a*b* of the slot color, for nearest-color matching. */
  lab: readonly [number, number, number];
}

export interface ColorWheelModel {
  /** Attribute of the wheel channel, e.g. `Color1`. */
  attribute: string;
  entries: readonly ColorWheelEntry[];
}

export interface ColorCellModel {
  /** Cell index, or undefined for fixture-level (non-cell) channels. */
  cell?: number;
  /** `ColorAdd_*` attribute names present for this cell (empty when there is no R/G/B). */
  emitters: ReadonlySet<string>;
  /** `ColorSub_C/M/Y` attribute names present for this cell. */
  cmy: ReadonlySet<string>;
  wheel: ColorWheelModel | null;
}

/** Color capability of one fixture: one entry per cell (or a single un-celled entry). */
export interface FixtureColorModel {
  cells: readonly ColorCellModel[];
}

/** The model of a fixture with no color control. */
export const NO_COLOR_MODEL: FixtureColorModel = { cells: [] };

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Linear sRGB (0..1) to CIE L*a*b* (D65). */
export function linearRgbToLab(r: number, g: number, b: number): [number, number, number] {
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** Parse `#rrggbb` (sRGB) into linear RGB. */
export function hexToLinear(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [
    srgbToLinear(((n >> 16) & 255) / 255),
    srgbToLinear(((n >> 8) & 255) / 255),
    srgbToLinear((n & 255) / 255),
  ];
}

function wheelModel(
  profile: FixtureProfile,
  channels: readonly ChannelDef[],
): ColorWheelModel | null {
  const candidates = channels
    .filter((c) => /^Color\d+$/.test(c.attribute))
    .sort((a, b) => (a.attribute === 'Color1' ? -1 : b.attribute === 'Color1' ? 1 : 0));
  for (const channel of candidates) {
    const max = 2 ** channel.resolution - 1;
    const entries: ColorWheelEntry[] = [];
    for (const cap of channel.capabilities ?? []) {
      if (cap.wheelId === undefined || cap.slotIndex === undefined) continue;
      const slot = profile.wheels?.find((w) => w.id === cap.wheelId)?.slots[cap.slotIndex];
      if (!slot) continue;
      const hex = slot.color ?? (cap.kind === 'open' ? '#ffffff' : undefined);
      if (hex === undefined) continue;
      const [r, g, b] = hexToLinear(hex);
      entries.push({ value: (cap.dmxFrom + cap.dmxTo) / 2 / max, lab: linearRgbToLab(r, g, b) });
    }
    if (entries.length > 0) return { attribute: channel.attribute, entries };
  }
  return null;
}

/**
 * Derive the color model of a fixture from the channels of its mode. Channels are grouped by
 * `cell`; a group with no color capability is dropped.
 */
export function buildColorModel(
  profile: FixtureProfile,
  channels: readonly ChannelDef[],
): FixtureColorModel {
  const byCell = new Map<number | undefined, ChannelDef[]>();
  for (const channel of channels) {
    const list = byCell.get(channel.cell);
    if (list) list.push(channel);
    else byCell.set(channel.cell, [channel]);
  }
  const cells: ColorCellModel[] = [];
  for (const [cell, list] of byCell) {
    const emitters = new Set<string>();
    const cmy = new Set<string>();
    for (const c of list) {
      if (c.attribute.startsWith('ColorAdd_')) emitters.add(c.attribute);
      else if (/^ColorSub_[CMY]$/.test(c.attribute)) cmy.add(c.attribute);
    }
    const hasRgb =
      emitters.has('ColorAdd_R') || emitters.has('ColorAdd_G') || emitters.has('ColorAdd_B');
    const wheel = wheelModel(profile, list);
    if (!hasRgb && cmy.size === 0 && !wheel) continue;
    const model: ColorCellModel = { emitters: hasRgb ? emitters : new Set(), cmy, wheel };
    if (cell !== undefined) model.cell = cell;
    cells.push(model);
  }
  cells.sort((a, b) => (a.cell ?? -1) - (b.cell ?? -1));
  return { cells };
}

/** Amber emitters in order of preference, with the green share of their color (red is 1). */
const AMBERS: readonly (readonly [string, number])[] = [
  ['ColorAdd_A', 0.5],
  ['ColorAdd_RY', 0.25],
];
/** Lime emitters in order of preference, with the red share of their color (green is 1). */
const LIMES: readonly (readonly [string, number])[] = [
  ['ColorAdd_L', 0.5],
  ['ColorAdd_GY', 0.6],
];

function resolveCell(intent: ColorIntent, cell: ColorCellModel, out: Record<string, number>): void {
  let r = clamp01(intent.r);
  let g = clamp01(intent.g);
  let b = clamp01(intent.b);
  const key = (attribute: string) => formatAttributeKey(attribute, cell.cell);

  if (cell.emitters.size > 0) {
    const e = cell.emitters;
    const whites = e.has('ColorAdd_W')
      ? ['ColorAdd_W']
      : ['ColorAdd_WW', 'ColorAdd_CW'].filter((a) => e.has(a));
    const w = intent.whiteBoost && whites.length > 0 ? Math.min(r, g, b) : 0;
    for (const a of whites) out[key(a)] = w;
    r -= w;
    g -= w;
    b -= w;
    const amber = AMBERS.find(([attribute]) => e.has(attribute));
    if (amber) {
      const [attribute, share] = amber;
      const a = r > g ? Math.min(r, g / share) : 0;
      out[key(attribute)] = a;
      r -= a;
      g -= a * share;
    }
    const lime = LIMES.find(([attribute]) => e.has(attribute));
    if (lime) {
      const [attribute, share] = lime;
      const l = g > r ? Math.min(g, r / share) : 0;
      out[key(attribute)] = l;
      r -= l * share;
      g -= l;
    }
    if (e.has('ColorAdd_R')) out[key('ColorAdd_R')] = clamp01(r);
    if (e.has('ColorAdd_G')) out[key('ColorAdd_G')] = clamp01(g);
    if (e.has('ColorAdd_B')) out[key('ColorAdd_B')] = clamp01(b);
    if (e.has('ColorAdd_UV')) out[key('ColorAdd_UV')] = 0;
    return;
  }

  if (cell.cmy.size > 0) {
    if (cell.cmy.has('ColorSub_C')) out[key('ColorSub_C')] = 1 - r;
    if (cell.cmy.has('ColorSub_M')) out[key('ColorSub_M')] = 1 - g;
    if (cell.cmy.has('ColorSub_Y')) out[key('ColorSub_Y')] = 1 - b;
    return;
  }

  if (cell.wheel) {
    const [L, A, B] = linearRgbToLab(r, g, b);
    let best = cell.wheel.entries[0];
    let bestDist = Infinity;
    for (const entry of cell.wheel.entries) {
      const dist = (entry.lab[0] - L) ** 2 + (entry.lab[1] - A) ** 2 + (entry.lab[2] - B) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        best = entry;
      }
    }
    if (best) out[key(cell.wheel.attribute)] = best.value;
  }
}

/**
 * Resolve a color intent for one fixture. Returns attribute-key → normalized value, with a
 * `.cell` suffix on keys of celled channels. With `onlyCell`, only that cell's channels are
 * resolved (for `Color.3`-style scoped values). Fixtures without color support yield `{}`.
 */
export function resolveColor(
  intent: ColorIntent,
  model: FixtureColorModel,
  onlyCell?: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const cell of model.cells) {
    if (onlyCell !== undefined && cell.cell !== onlyCell) continue;
    resolveCell(intent, cell, out);
  }
  return out;
}

/**
 * {@link resolveColor} for storing a color as channel values (SPEC §4.5): additionally every
 * `ColorAdd_*` emitter of the resolved cells that the color does not use is 0, so the result
 * replaces the fixture's earlier color completely.
 */
export function resolveColorChannels(
  intent: ColorIntent,
  model: FixtureColorModel,
  onlyCell?: number,
): Record<string, number> {
  const out = resolveColor(intent, model, onlyCell);
  for (const cell of model.cells) {
    if (onlyCell !== undefined && cell.cell !== onlyCell) continue;
    for (const attribute of cell.emitters) {
      const key = formatAttributeKey(attribute, cell.cell);
      if (!(key in out)) out[key] = 0;
    }
  }
  return out;
}
