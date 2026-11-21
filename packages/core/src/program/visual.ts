import { parseAttributeKey } from '../attributes.js';
import { applyBeam, buildBeamLayout, isBeamAttribute } from './visual-beam.js';
import type { BeamChannelInfo, BeamLayout, BeamVisual } from './visual-beam.js';
import type { ProgramContext } from './values.js';
import type { ProgramSlot } from './types.js';

/**
 * Visual state of fixtures (SPEC §5.4, §9.4 `state:fixtures`): a small per-fixture summary of
 * a set of slot values that a visualizer (the 2D plan, later 3D) can render directly. The
 * server uses the same function for the live stream and for cue previews, and the web UI can
 * call it on slot values it receives.
 *
 * ```ts
 * const layout = buildVisualLayout(program.slots);          // once per program version
 * const visuals = fixtureVisualState(slotValues, layout);   // per frame
 * ```
 *
 * Rules:
 * - **intensity**: the highest value of the fixture's intensity slots (real and virtual
 *   dimmers; several cells give the brightest). A fixture with no intensity channel at all is
 *   always on (1).
 * - **color**: the colour the fixture emits at full intensity (NOT multiplied by intensity),
 *   sRGB-encoded 0..1, averaged over the fixture's coloured cells.
 *   - additive emitters (`ColorAdd_*`) are summed with approximate primaries (R, G, B, white
 *     emitters, amber (1, .5, 0), lime (.5, 1, 0), UV, ...) and clamped;
 *   - CMY (`ColorSub_*`): `rgb = 1 - cmy`;
 *   - colour wheels: the entry whose DMX value is nearest to the wheel slot's value (needs
 *     `wheels`, see {@link visualWheelsFromContext}; without it a wheel fixture shows white);
 *   - fixtures with no colour control are white.
 * - **pan / tilt**: the normalized values of the first `Pan` / `Tilt` slot, when present.
 * - **beam fields** (`zoom`, `strobeHz`, `shutterClosed`, `gobo`, `prism`, `iris`): see
 *   `visual-beam.ts`. They need the channel capabilities, so they are only derived for a layout
 *   built with `buildVisualLayoutFromContext` (or with `beam` given to `buildVisualLayout`);
 *   defaults are omitted.
 *
 * Slot values are normalized 0..1, as produced by the engine (`getSlotValues()`, after masters
 * and before the virtual dimmer) or by cue resolution.
 */

export interface FixtureVisual extends BeamVisual {
  fixtureId: string;
  /** 0..1. */
  intensity: number;
  /** sRGB-encoded 0..1, at full intensity. */
  color: { r: number; g: number; b: number };
  /** Normalized 0..1; absent when the fixture has no pan/tilt. */
  pan?: number;
  tilt?: number;
}

/** A colour wheel's slots as (DMX-normalized value, linear RGB) pairs. */
export interface WheelColors {
  entries: readonly { value: number; rgb: readonly [number, number, number] }[];
}

interface CellLayout {
  /** Emitter slots with their approximate linear-RGB primaries. */
  emitters: { slot: number; rgb: readonly [number, number, number] }[];
  cmy: { c: number; m: number; y: number };
  wheel: { slot: number; colors: WheelColors } | null;
}

interface FixtureLayout {
  fixtureId: string;
  intensity: number[];
  cells: CellLayout[];
  pan: number;
  tilt: number;
  beam: BeamLayout | null;
}

/** Precomputed slot lookups per fixture for {@link fixtureVisualState}. */
export interface VisualLayout {
  fixtures: readonly FixtureLayout[];
}

const PRIMARIES: Readonly<Record<string, readonly [number, number, number]>> = {
  ColorAdd_R: [1, 0, 0],
  ColorAdd_G: [0, 1, 0],
  ColorAdd_B: [0, 0, 1],
  ColorAdd_W: [1, 1, 1],
  ColorAdd_WW: [1, 0.82, 0.62],
  ColorAdd_CW: [0.82, 0.92, 1],
  ColorAdd_A: [1, 0.5, 0],
  ColorAdd_L: [0.5, 1, 0],
  ColorAdd_UV: [0.35, 0, 1],
  ColorAdd_RY: [1, 0.25, 0],
  ColorAdd_GY: [0.6, 1, 0],
  ColorAdd_GC: [0, 1, 0.5],
  ColorAdd_BC: [0, 0.5, 1],
  ColorAdd_BM: [0.5, 0, 1],
  ColorAdd_RM: [1, 0, 0.5],
  ColorAdd_M: [1, 0, 1],
  ColorAdd_C: [0, 1, 1],
};

/**
 * Build the per-fixture lookups from a program's slots. `wheels` maps a slot index to its
 * colour wheel table (see {@link visualWheelsFromContext}).
 */
export function buildVisualLayout(
  slots: readonly ProgramSlot[],
  wheels?: ReadonlyMap<number, WheelColors>,
  beam?: ReadonlyMap<number, BeamChannelInfo>,
): VisualLayout {
  const byFixture = new Map<string, { layout: FixtureLayout; cells: Map<number, CellLayout> }>();
  slots.forEach((slot, index) => {
    let entry = byFixture.get(slot.fixtureId);
    if (!entry) {
      entry = {
        layout: {
          fixtureId: slot.fixtureId,
          intensity: [],
          cells: [],
          pan: -1,
          tilt: -1,
          beam: null,
        },
        cells: new Map(),
      };
      byFixture.set(slot.fixtureId, entry);
    }
    const { attribute: name, cell } = parseAttributeKey(slot.attribute);
    if (slot.intensity) {
      entry.layout.intensity.push(index);
      return;
    }
    if (name === 'Pan' && entry.layout.pan < 0) entry.layout.pan = index;
    else if (name === 'Tilt' && entry.layout.tilt < 0) entry.layout.tilt = index;

    const beamInfo = beam?.get(index);
    if (beamInfo && cell === undefined && isBeamAttribute(name)) {
      entry.layout.beam = buildBeamLayout(entry.layout.beam, name, index, beamInfo);
      return;
    }

    const wheel = wheels?.get(index);
    const primary = PRIMARIES[name];
    const isCmy = /^ColorSub_[CMY]$/.test(name);
    if (!primary && !isCmy && !wheel) return;
    const cellKey = cell ?? -1;
    let layout = entry.cells.get(cellKey);
    if (!layout) {
      layout = { emitters: [], cmy: { c: -1, m: -1, y: -1 }, wheel: null };
      entry.cells.set(cellKey, layout);
      entry.layout.cells.push(layout);
    }
    if (primary) layout.emitters.push({ slot: index, rgb: primary });
    else if (isCmy) {
      if (name === 'ColorSub_C') layout.cmy.c = index;
      else if (name === 'ColorSub_M') layout.cmy.m = index;
      else layout.cmy.y = index;
    } else if (wheel) layout.wheel = { slot: index, colors: wheel };
  });
  return { fixtures: [...byFixture.values()].map((e) => e.layout) };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function encodeSrgb(linear: number): number {
  const v = clamp01(linear);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function cellColor(
  values: ArrayLike<number>,
  cell: CellLayout,
): readonly [number, number, number] | null {
  if (cell.emitters.length > 0) {
    let r = 0;
    let g = 0;
    let b = 0;
    for (const e of cell.emitters) {
      const v = values[e.slot] ?? 0;
      r += v * e.rgb[0];
      g += v * e.rgb[1];
      b += v * e.rgb[2];
    }
    return [clamp01(r), clamp01(g), clamp01(b)];
  }
  const { c, m, y } = cell.cmy;
  if (c >= 0 || m >= 0 || y >= 0) {
    return [
      1 - (c >= 0 ? (values[c] ?? 0) : 0),
      1 - (m >= 0 ? (values[m] ?? 0) : 0),
      1 - (y >= 0 ? (values[y] ?? 0) : 0),
    ];
  }
  if (cell.wheel) {
    const v = values[cell.wheel.slot] ?? 0;
    let best: WheelColors['entries'][number] | undefined;
    let bestDist = Infinity;
    for (const entry of cell.wheel.colors.entries) {
      const dist = Math.abs(entry.value - v);
      if (dist < bestDist) {
        bestDist = dist;
        best = entry;
      }
    }
    return best ? best.rgb : null;
  }
  return null;
}

function visualOf(values: ArrayLike<number>, f: FixtureLayout): FixtureVisual {
  let intensity = f.intensity.length === 0 ? 1 : 0;
  for (const slot of f.intensity) intensity = Math.max(intensity, values[slot] ?? 0);

  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (const cell of f.cells) {
    const c = cellColor(values, cell);
    if (!c) continue;
    r += c[0];
    g += c[1];
    b += c[2];
    n++;
  }
  if (n === 0) {
    r = g = b = 1;
  } else {
    r /= n;
    g /= n;
    b /= n;
  }
  const visual: FixtureVisual = {
    fixtureId: f.fixtureId,
    intensity: clamp01(intensity),
    color: { r: encodeSrgb(r), g: encodeSrgb(g), b: encodeSrgb(b) },
  };
  if (f.pan >= 0) visual.pan = clamp01(values[f.pan] ?? 0);
  if (f.tilt >= 0) visual.tilt = clamp01(values[f.tilt] ?? 0);
  if (f.beam) applyBeam(values, f.beam, visual);
  return visual;
}

/** The visual summary of every fixture in the layout, in layout order. */
export function fixtureVisualState(
  slotValues: ArrayLike<number>,
  layout: VisualLayout,
): FixtureVisual[] {
  return layout.fixtures.map((f) => visualOf(slotValues, f));
}

/** The visual summary of the fixture at `index` in `layout.fixtures`. */
export function fixtureVisualAt(
  slotValues: ArrayLike<number>,
  layout: VisualLayout,
  index: number,
): FixtureVisual | undefined {
  const f = layout.fixtures[index];
  return f ? visualOf(slotValues, f) : undefined;
}

/** CIE L*a*b* (D65) to linear sRGB, clamped; the inverse of the colour engine's conversion. */
function labToLinearRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number) => (t * t * t > 216 / 24389 ? t * t * t : (116 * t - 16) / (24389 / 27));
  const x = inv(fx) * 0.95047;
  const y = inv(fy);
  const z = inv(fz) * 1.08883;
  return [
    clamp01(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    clamp01(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    clamp01(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

/**
 * Colour wheel tables for {@link buildVisualLayout}, from a compiled program context: for each
 * fixture cell with a colour wheel (and no emitters), the wheel slot's index and its slot
 * colours.
 */
export function visualWheelsFromContext(
  ctx: Pick<ProgramContext, 'index' | 'slots'>,
): Map<number, WheelColors> {
  const out = new Map<number, WheelColors>();
  const seen = new Set<string>();
  for (const slot of ctx.slots) {
    if (seen.has(slot.fixtureId)) continue;
    seen.add(slot.fixtureId);
    for (const cell of ctx.index.colorModel(slot.fixtureId).cells) {
      if (!cell.wheel || cell.emitters.size > 0 || cell.cmy.size > 0) continue;
      const key =
        cell.cell === undefined ? cell.wheel.attribute : `${cell.wheel.attribute}.${cell.cell}`;
      const index = ctx.index.slotByKey(slot.fixtureId, key);
      if (index < 0) continue;
      out.set(index, {
        entries: cell.wheel.entries.map((e) => ({
          value: e.value,
          rgb: labToLinearRgb(e.lab[0], e.lab[1], e.lab[2]),
        })),
      });
    }
  }
  return out;
}

/** {@link buildVisualLayout} for a program context, including colour wheels. */
export function buildVisualLayoutFromContext(
  ctx: Pick<ProgramContext, 'index' | 'slots'> &
    Partial<Pick<ProgramContext, 'fixtures' | 'profiles'>>,
): VisualLayout {
  return buildVisualLayout(ctx.slots, visualWheelsFromContext(ctx), beamChannelsFromContext(ctx));
}

/**
 * The channels behind the beam attributes (zoom, shutter, gobo, prism, iris) of a program
 * context, by slot index, for {@link buildVisualLayout}. Empty when the context has no
 * fixtures / profiles.
 */
export function beamChannelsFromContext(
  ctx: Pick<ProgramContext, 'index' | 'slots'> &
    Partial<Pick<ProgramContext, 'fixtures' | 'profiles'>>,
): Map<number, BeamChannelInfo> {
  const out = new Map<number, BeamChannelInfo>();
  const { fixtures, profiles } = ctx;
  if (!fixtures || !profiles) return out;
  ctx.slots.forEach((slot, index) => {
    const channel = ctx.index.channelOf(index);
    if (!channel || channel.cell !== undefined) return;
    if (!isBeamAttribute(channel.attribute)) return;
    const fixture = fixtures.get(slot.fixtureId);
    const profile = fixture ? profiles.get(fixture.profileId) : undefined;
    if (!profile) return;
    out.set(index, {
      channel,
      wheels: profile.wheels ?? [],
      beamAngleDeg: profile.physical?.beamAngleDeg,
    });
  });
  return out;
}
