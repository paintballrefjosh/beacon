import { formatAttributeKey } from '../attributes.js';
import type { ChannelDef, ColorIntent, FixtureProfile } from '../schemas/index.js';

/**
 * The colour engine (SPEC §4.5). Pure functions that turn a {@link ColorIntent} (linear RGB
 * plus a white-boost flag) into attribute values for one fixture, based on a
 * {@link FixtureColorModel} derived from the fixture's channels.
 *
 * Model selection, per cell (first match wins):
 *
 * 1. **Additive emitters** (`ColorAdd_*`, needs at least one of R/G/B): RGB, RGBW, RGBA,
 *    RGBAW, RGBAL+UV and white-pair (WW/CW) variants.
 * 2. **CMY** (`ColorSub_C/M/Y`): `C = 1 - r`, `M = 1 - g`, `Y = 1 - b` (whiteBoost ignored).
 * 3. **Colour wheel** (`Color1`, else the first `ColorN` with coloured slots): the slot whose
 *    hex colour is nearest the intent in CIE L*a*b* (ΔE76); the value is the slot's capability
 *    DMX range midpoint, normalized. `whiteBoost` is ignored.
 * 4. Otherwise (plain dimmers, single-colour fixtures): no colour support, nothing is output.
 *
 * Emitter rules (all on linear values, residuals never go negative):
 * - **White** (`ColorAdd_W`, or `WW`+`CW` when there is no plain `W`): only when
 *   `whiteBoost`. `w = min(r, g, b)`, subtracted from r/g/b (extraction), so hue and
 *   saturation are preserved and neutral colours move onto the white emitter. Without
 *   `whiteBoost` the white emitters get 0.
 * - **Amber** (`ColorAdd_A`, modelled as RGB (1, 0.5, 0)) is extracted when `r > g`:
 *   `a = min(r, 2g)`. **Lime** (`ColorAdd_L`, modelled as (0.5, 1, 0)) when `g > r`:
 *   `l = min(g, 2r)`. Both apply regardless of `whiteBoost` (they extend gamut rather than
 *   change appearance) and run after white extraction. Best effort: real emitter chromaticity
 *   is not used yet.
 * - **UV** (`ColorAdd_UV`) is output as 0: a colour intent has no UV component.
 */

/** Conventional attribute key under which a colour intent is stored in cue/preset values. */
export const COLOR_ATTRIBUTE = 'Color';

export interface ColorWheelEntry {
  /** Normalized channel value to select this slot (capability range midpoint). */
  value: number;
  /** L*a*b* of the slot colour, for nearest-colour matching. */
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

/** Colour capability of one fixture: one entry per cell (or a single un-celled entry). */
export interface FixtureColorModel {
  cells: readonly ColorCellModel[];
}

/** The model of a fixture with no colour control. */
export const NO_COLOR_MODEL: FixtureColorModel = { cells: [] };

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function srgbToLinear(c: number): number {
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
function hexToLinear(hex: string): [number, number, number] {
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
 * Derive the colour model of a fixture from the channels of its mode. Channels are grouped by
 * `cell`; a group with no colour capability is dropped.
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
    if (e.has('ColorAdd_A')) {
      const a = r > g ? Math.min(r, 2 * g) : 0;
      out[key('ColorAdd_A')] = a;
      r -= a;
      g -= a * 0.5;
    }
    if (e.has('ColorAdd_L')) {
      const l = g > r ? Math.min(g, 2 * r) : 0;
      out[key('ColorAdd_L')] = l;
      r -= l * 0.5;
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
 * Resolve a colour intent for one fixture. Returns attribute-key → normalized value, with a
 * `.cell` suffix on keys of celled channels. With `onlyCell`, only that cell's channels are
 * resolved (for `Color.3`-style scoped values). Fixtures without colour support yield `{}`.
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
