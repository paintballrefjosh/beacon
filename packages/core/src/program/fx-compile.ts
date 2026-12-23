import type { AttributeCategory } from '../attributes.js';
import { POSITION_SHAPES, WAVEFORMS } from '../schemas/index.js';
import type { FixtureId } from '../ids.js';
import type {
  AttributeValues,
  EffectInstance,
  EffectOverlapSetting,
  FixtureValues,
  GROUPING_DIRECTIONS,
  Preset,
} from '../schemas/index.js';
import { resolveColor } from './color.js';
import type { Diagnostic, DiagnosticRef } from './diagnostics.js';
import { expandSelection } from './selection.js';
import type { ProgramEffect, ProgramWaveformId } from './types.js';
import { refGives } from './preset-link.js';
import type { ProgramContext, Reporter } from './values.js';

/**
 * Effect compilation (SPEC §6): turns an {@link EffectInstance} into a {@link ProgramEffect}
 * (slots, baked per-slot phases, resolved chase colors). Pure; never throws on bad data.
 *
 * ## Targets
 * `targets.groupId` (expanded in group order with {@link expandSelection}) followed by
 * `targets.fixtureIds`, de-duplicated with first occurrence winning. Unknown groups and
 * fixtures (deleted, or no layout because the profile/mode is missing) are reported once each
 * and dropped.
 *
 * ## Attributes (`waveform` and `spatial` kinds)
 * An explicit list names attribute keys: a bare name matches every cell (`ColorAdd_R`), `Name.N`
 * one cell. A category (`Intensity`, `Color`, ...) matches every slot of the fixture in that
 * category, all cells, **except snap slots** (wheel selectors and other discrete channels
 * cannot be modulated). A fixture with a virtual dimmer exposes it as `Dimmer`/category
 * `Intensity`, so an Intensity waveform drives the virtual slot. `position-shape` always drives
 * `Pan`/`Tilt` (every cell) and `color-chase` the color slots the color engine writes;
 * `attributes` is ignored for those two. Fixtures without any matching slot are skipped; one
 * warning per effect lists them. An effect that ends up driving nothing compiles to `null`.
 *
 * ## Phase baking (see {@link bakePhases})
 * All slots of one fixture share its phase (a shape's pan/tilt pair too). Phases are in cycles,
 * wrapped to 0..1. The index counts only the fixtures the effect actually drives.
 * Non-spatial, for the fixture at index `i` of `n` (target order):
 *
 * 1. **wings** `W`: `L = ceil(n / W)`; wing `s = floor(i / L)`, position `j = i - s * L`; odd
 *    wings are mirrored: `j = L - 1 - j`. (`W=2, n=8`: 0 1 2 3 3 2 1 0.) Wings > 1 give a
 *    symmetric pattern about the centre of the group.
 * 2. **blocks** `B` is the number of consecutive fixtures that share a phase (`B=1`, the default,
 *    gives every fixture its own phase): block `k = floor(j / B)` out of `nb = ceil(L / B)`.
 * 3. **direction** maps `k` to a normalized position `u` in `[0, 1)`:
 *    - `forward`: `u = k / nb`
 *    - `reverse`: `u = (nb - 1 - k) / nb`
 *    - `bounce`: `u = (nb - 1) / nb * min(k, nb - 1 - k) / floor((nb - 1) / 2)` (ends first,
 *      peak in the middle; 0 when `nb < 3`)
 *    - `center-out`: `c = (nb - 1) / 2`; `u = (nb - 1) / nb * |k - c| / c` (centre first, ends
 *      last; 0 when `nb = 1`)
 * 4. `phase = frac(start / 360 + spreadDeg / 360 * u)`.
 *
 * So `spreadDeg = 360` with the defaults spreads `n` fixtures evenly over exactly one cycle
 * (`i / n`).
 *
 * With **overlap** set `spreadDeg` is not used: the fixtures take turns, see {@link bakeTurns}.
 *
 * **Spatial** effects ignore `spreadDeg`/`blocks`/`wings`: `phase = frac(start / 360 + d / widthM)`
 * where `d` is the fixture position along `spatial.axis` in metres (`x`, `y`, or `radial` =
 * `hypot(x, y)` from the venue origin); `direction: 'reverse'` negates `d`. With **overlap** they
 * take turns in the order of `d` and `widthM` is not used either, see {@link bakeSpatialTurns}.
 *
 * ## Chase
 * `steps = colors.length`. Each color is resolved per fixture with {@link resolveColor}; one
 * entry per color slot the fixture has, `stepValues[entry * steps + step]`. Emitted
 * `mode: 'absolute'`. `duty` is the lit fraction of each step (the rest is dark, for strobing
 * chases) and defaults to `1` (solid colors). `stepFade` is `0` (steps snap); the schema has no
 * crossfade field yet.
 *
 * ## Other fields
 * `waveform` is the index in `WAVEFORMS` (`spatial` defaults to `sine` when unset), `shape` the
 * index in `POSITION_SHAPES`; rate/size/offset/mode are passed through; `duty` defaults to
 * `0.5` (`1` for chases), `fadeInSec`/`fadeOutSec` to `0`.
 */

type Grouping = EffectInstance['grouping'];
type Direction = (typeof GROUPING_DIRECTIONS)[number];

function wrap01(x: number): number {
  const w = Math.fround(x - Math.floor(x));
  return w >= 1 || Number.isNaN(w) ? 0 : w;
}

function direct(direction: Direction, k: number, nb: number): number {
  switch (direction) {
    case 'forward':
      return k / nb;
    case 'reverse':
      return (nb - 1 - k) / nb;
    case 'bounce': {
      const peak = Math.floor((nb - 1) / 2);
      return peak === 0 ? 0 : (((nb - 1) / nb) * Math.min(k, nb - 1 - k)) / peak;
    }
    case 'center-out': {
      const c = (nb - 1) / 2;
      return c === 0 ? 0 : (((nb - 1) / nb) * Math.abs(k - c)) / c;
    }
  }
}

/**
 * Phases (cycles, 0..1) of `count` fixtures in target order for a non-spatial effect. See the
 * module notes for the formulas.
 */
export function bakePhases(
  count: number,
  phase: { start: number; spreadDeg: number },
  grouping: Grouping,
): number[] {
  const out: number[] = [];
  if (count <= 0) return out;
  const wings = Math.max(1, Math.min(grouping.wings, count));
  const blocks = Math.max(1, grouping.blocks);
  const L = Math.ceil(count / wings);
  const nb = Math.ceil(L / blocks);
  const start = phase.start / 360;
  const spread = phase.spreadDeg / 360;
  for (let i = 0; i < count; i++) {
    const wing = Math.floor(i / L);
    let j = i - wing * L;
    if (wing % 2 === 1) j = L - 1 - j;
    const k = Math.floor(j / blocks);
    out.push(wrap01(start + spread * direct(grouping.direction, k, nb)));
  }
  return out;
}

/** When every fixture has its turn (see {@link bakeTurns}). */
export interface EffectTurns {
  /** Phase per fixture (cycles, 0..1): its own cycle starts with its turn. */
  phases: number[];
  /** The part of the cycle one turn lasts (1 = the whole cycle, all together). */
  window: number;
  /** How many turns long the cycle is: `1 / window`. */
  turns: number;
}

/**
 * The turns of `count` fixtures with Overlap (SPEC §6). Wings, blocks and direction put the
 * fixtures in `m` places as in {@link bakePhases} (fixtures in the same place run together).
 * With a turn as the unit, a place starts `d = 1 - amount` after the one before it, so a whole
 * pass takes `P = 1 + (m - 1) d` and place `r` runs from `r d` to `r d + 1`. The next pass starts
 * when the last turn has finished. In cycles (one pass): `window = 1 / P`,
 * `phase = frac(start / 360 - r d / P)`.
 */
export function bakeTurns(
  count: number,
  start: number,
  grouping: Grouping,
  amount: number,
): EffectTurns {
  if (count <= 0) return { phases: [], window: 1, turns: 1 };
  const wings = Math.max(1, Math.min(grouping.wings, count));
  const blocks = Math.max(1, grouping.blocks);
  const L = Math.ceil(count / wings);
  const nb = Math.ceil(L / blocks);
  const places: number[] = [];
  for (let i = 0; i < count; i++) {
    const wing = Math.floor(i / L);
    let j = i - wing * L;
    if (wing % 2 === 1) j = L - 1 - j;
    const k = Math.floor(j / blocks);
    switch (grouping.direction) {
      case 'forward':
        places.push(k);
        break;
      case 'reverse':
        places.push(nb - 1 - k);
        break;
      case 'bounce':
        places.push(Math.min(k, nb - 1 - k));
        break;
      case 'center-out':
        places.push(Math.floor(Math.abs(k - (nb - 1) / 2)));
        break;
    }
  }
  return turnsOf(places, start, amount);
}

/** Lights closer together than this along the axis (metres) have the same turn. */
const SAME_PLACE_M = 0.1;

/**
 * The turns of a spatial effect with Overlap: `distances` (metres along the axis, per fixture)
 * give the order, lowest first. Fixtures within {@link SAME_PLACE_M} of the first one of a place
 * share it. Only the order counts: a gap between two lights does not make a pause.
 */
export function bakeSpatialTurns(
  distances: readonly number[],
  start: number,
  amount: number,
): EffectTurns {
  if (distances.length === 0) return { phases: [], window: 1, turns: 1 };
  const order = distances.map((_, i) => i);
  order.sort((a, b) => (distances[a] as number) - (distances[b] as number));
  const places: number[] = [];
  let place = -1;
  let first = -Infinity;
  for (const i of order) {
    const d = distances[i] as number;
    if (d - first > SAME_PLACE_M) {
      place++;
      first = d;
    }
    places[i] = place;
  }
  return turnsOf(places, start, amount);
}

function turnsOf(places: readonly number[], start: number, amount: number): EffectTurns {
  const m = Math.max(...places) + 1;
  const d = 1 - Math.min(1, Math.max(0, amount));
  const turns = 1 + (m - 1) * d;
  return {
    phases: places.map((r) => wrap01(start / 360 - (r * d) / turns)),
    window: 1 / turns,
    turns,
  };
}

/**
 * The rate of an effect whose cycle is a pass of `turns` turns: as given when it counts passes,
 * slowed down when it counts turns (`per: 'fixture'`).
 */
export function passRate(
  rate: EffectInstance['rate'],
  per: EffectOverlapSetting['per'],
  turns: number,
): ProgramEffect['rate'] {
  const by = per === 'fixture' ? turns : 1;
  return rate.mode === 'hz'
    ? { mode: 'hz', hz: rate.hz / by }
    : { mode: 'tempo', multiplier: rate.multiplier / by };
}

interface Driven {
  fixtureId: string;
  slots: number[];
  roles: number[];
  /** Chase: `rows[entry][step]`. */
  rows?: number[][];
}

function targetsOf(
  fx: EffectInstance,
  ctx: ProgramContext,
  report: Reporter,
  ref: DiagnosticRef,
): string[] {
  const selection: string[] = [];
  const groupId = fx.targets.groupId as string | undefined;
  if (groupId !== undefined) {
    if (ctx.groups.has(groupId)) selection.push(groupId);
    else {
      report({ level: 'warning', message: `Effect "${fx.name}": unknown group ${groupId}`, ref });
    }
  }
  const own = (fx.targets.fixtureIds ?? []) as string[];
  const ids = expandSelection([...selection, ...own], ctx.groups);
  const known: string[] = [];
  for (const id of ids) {
    if (ctx.index.hasFixture(id)) known.push(id);
    else {
      report({
        level: 'warning',
        message: `Effect "${fx.name}": unknown fixture ${id} (deleted, or its profile/mode is missing)`,
        ref: { ...ref, fixtureId: id },
      });
    }
  }
  return known;
}

function attributeSlots(
  fixtureId: string,
  attributes: readonly string[] | AttributeCategory,
  ctx: ProgramContext,
): number[] {
  const seen = new Set<number>();
  if (typeof attributes === 'string') {
    for (const i of ctx.index.fixtureSlots(fixtureId)) {
      const slot = ctx.slots[i];
      if (slot && slot.category === attributes && !slot.snap) seen.add(i);
    }
  } else {
    for (const name of attributes) {
      for (const i of ctx.index.slotsForKey(fixtureId, name)) seen.add(i);
    }
  }
  return [...seen];
}

function drivenFor(fx: EffectInstance, fixtureId: string, ctx: ProgramContext): Driven | null {
  if (fx.kind === 'position-shape') {
    const pan = ctx.index.slotsForKey(fixtureId, 'Pan');
    const tilt = ctx.index.slotsForKey(fixtureId, 'Tilt');
    const slots = [...pan, ...tilt];
    if (slots.length === 0) return null;
    return { fixtureId, slots, roles: [...pan.map(() => 1), ...tilt.map(() => 2)] };
  }
  if (fx.kind === 'color-chase') {
    const colors = fx.colors ?? [];
    const model = ctx.index.colorModel(fixtureId);
    const results = colors.map((c) => resolveColor(c, model));
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const r of results) {
      for (const key in r) {
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
    }
    const slots: number[] = [];
    const rows: number[][] = [];
    for (const key of keys) {
      const slot = ctx.index.slotByKey(fixtureId, key);
      if (slot < 0) continue;
      slots.push(slot);
      rows.push(results.map((r) => r[key] ?? 0));
    }
    if (slots.length === 0) return null;
    return { fixtureId, slots, roles: slots.map(() => 0), rows };
  }
  const slots = attributeSlots(fixtureId, fx.attributes, ctx);
  if (slots.length === 0) return null;
  return { fixtureId, slots, roles: slots.map(() => 0) };
}

function spatialDistance(fx: EffectInstance, fixtureId: string, ctx: ProgramContext): number {
  const p = ctx.fixtures.get(fixtureId)?.position ?? { x: 0, y: 0, z: 0 };
  const axis = fx.spatial?.axis ?? 'x';
  const d = axis === 'x' ? p.x : axis === 'y' ? p.y : Math.hypot(p.x, p.y);
  return fx.grouping.direction === 'reverse' ? -d : d;
}

/** Two effects that drive the same slot of the same fixture. */
export interface EffectOverlap {
  fixtureId: string;
  /** Id and name of the candidate effect, and of the effect it overlaps. */
  candidate: { id: string; name: string };
  other: { id: string; name: string };
}

/**
 * Where `candidates` drive the same slot of the same fixture as one of `others` (candidates are
 * not checked against each other), so two effects would fight over a channel. An effect and a different effect with
 * the same id are the same effect (the candidate replaces it), so equal ids never overlap.
 * Effects driving different slots of a fixture (a color wave and a pan/tilt shape) do not.
 */
export function findEffectOverlaps(
  candidates: readonly EffectInstance[],
  others: readonly EffectInstance[],
  ctx: ProgramContext,
): EffectOverlap[] {
  const quiet: Reporter = () => undefined;
  const slotsOf = (fx: EffectInstance): Map<string, Set<number>> => {
    const out = new Map<string, Set<number>>();
    for (const fixtureId of targetsOf(fx, ctx, quiet, {})) {
      const d = drivenFor(fx, fixtureId, ctx);
      if (d) out.set(fixtureId, new Set(d.slots));
    }
    return out;
  };
  const claimed = new Map<string, { fx: EffectInstance; slots: Map<string, Set<number>> }>();
  for (const fx of others) claimed.set(fx.id, { fx, slots: slotsOf(fx) });
  const overlaps: EffectOverlap[] = [];
  for (const fx of candidates) {
    const mine = slotsOf(fx);
    const against = [...claimed.values()].filter((o) => o.fx.id !== fx.id);
    for (const o of against) {
      for (const [fixtureId, slots] of mine) {
        const theirs = o.slots.get(fixtureId);
        if (theirs && [...slots].some((i) => theirs.has(i))) {
          overlaps.push({
            fixtureId,
            candidate: { id: fx.id, name: fx.name },
            other: { id: o.fx.id, name: o.fx.name },
          });
        }
      }
    }
  }
  return overlaps;
}

/** Compile with an explicit reporter (the building block of the exported helpers). */
export function compileEffectWith(
  fx: EffectInstance,
  ctx: ProgramContext,
  report: Reporter,
  ref: DiagnosticRef = {},
): ProgramEffect | null {
  const targets = targetsOf(fx, ctx, report, ref);
  const driven: Driven[] = [];
  const skipped: string[] = [];
  for (const fixtureId of targets) {
    const d = drivenFor(fx, fixtureId, ctx);
    if (d) driven.push(d);
    else skipped.push(ctx.fixtures.get(fixtureId)?.name ?? fixtureId);
  }
  if (skipped.length > 0) {
    const listed = skipped.slice(0, 3).join(', ') + (skipped.length > 3 ? ', ...' : '');
    report({
      level: 'warning',
      message: `Effect "${fx.name}": ${skipped.length} of ${targets.length} target fixtures have no matching attributes and are skipped (${listed})`,
      ref,
    });
  }
  if (driven.length === 0) {
    report({ level: 'warning', message: `Effect "${fx.name}" drives no slots`, ref });
    return null;
  }

  let fixturePhases: number[];
  const { overlap } = fx;
  let turns: EffectTurns | null = null;
  if (overlap) {
    turns =
      fx.kind === 'spatial'
        ? bakeSpatialTurns(
            driven.map((d) => spatialDistance(fx, d.fixtureId, ctx)),
            fx.phase.start,
            overlap.amount,
          )
        : bakeTurns(driven.length, fx.phase.start, fx.grouping, overlap.amount);
    fixturePhases = turns.phases;
  } else if (fx.kind === 'spatial') {
    const width = fx.spatial?.widthM ?? 1;
    const start = fx.phase.start / 360;
    fixturePhases = driven.map((d) =>
      wrap01(start + spatialDistance(fx, d.fixtureId, ctx) / width),
    );
  } else {
    fixturePhases = bakePhases(driven.length, fx.phase, fx.grouping);
  }

  const total = driven.reduce((n, d) => n + d.slots.length, 0);
  const slots = new Int32Array(total);
  const phases = new Float32Array(total);
  const roles = new Uint8Array(total);
  const waitLow = new Uint8Array(total);
  const chase = fx.kind === 'color-chase';
  const steps = chase ? (fx.colors?.length ?? 0) : 0;
  const stepValues = new Float32Array(chase ? total * steps : 0);
  let e = 0;
  driven.forEach((d, fi) => {
    d.slots.forEach((slot, si) => {
      slots[e] = slot;
      phases[e] = fixturePhases[fi] as number;
      roles[e] = d.roles[si] as number;
      // Waiting for its turn, an intensity swing stays at its low end; a mover eases (SPEC §6).
      const category = ctx.slots[slot]?.category;
      if (category === 'Position') waitLow[e] = 2;
      else if ((fx.kind === 'waveform' || fx.kind === 'spatial') && category === 'Intensity') {
        waitLow[e] = 1;
      }
      const row = d.rows?.[si];
      if (row) for (let s = 0; s < steps; s++) stepValues[e * steps + s] = row[s] as number;
      e++;
    });
  });

  const duty = fx.duty;
  return {
    id: fx.id,
    kind: fx.kind === 'position-shape' ? 'shape' : chase ? 'chase' : 'waveform',
    waveform: Math.max(0, WAVEFORMS.indexOf(fx.waveform ?? 'sine')) as ProgramWaveformId,
    shape: Math.max(0, POSITION_SHAPES.indexOf(fx.shape ?? 'circle')) as ProgramEffect['shape'],
    rate: passRate(fx.rate, overlap?.per ?? 'cycle', turns?.turns ?? 1),
    size: fx.size,
    offset: fx.offset,
    mode: chase ? 'absolute' : fx.mode,
    duty: duty ?? (chase ? 1 : 0.5),
    fadeInSec: fx.fadeInSec ?? 0,
    fadeOutSec: fx.fadeOutSec ?? 0,
    slots,
    phases,
    ...(turns && turns.window < 1 ? { window: turns.window, waitLow } : {}),
    roles,
    steps,
    stepValues,
    stepFade: 0,
  };
}

/** Compile one effect. Problems are appended to `diagnostics`. See the module notes. */
export function compileEffect(
  fx: EffectInstance,
  ctx: ProgramContext,
  diagnostics?: Diagnostic[],
  ref?: DiagnosticRef,
): ProgramEffect | null {
  return compileEffectWith(fx, ctx, (d) => diagnostics?.push(d), ref);
}

/**
 * Compile a list of effects (the programmer layer's effects, a cue's resolved effects).
 * Effects that drive nothing are dropped (with a diagnostic).
 */
export function compileEffects(
  effects: readonly EffectInstance[],
  ctx: ProgramContext,
  diagnostics?: Diagnostic[],
  ref?: DiagnosticRef,
): ProgramEffect[] {
  const out: ProgramEffect[] = [];
  for (const fx of effects) {
    const compiled = compileEffect(fx, ctx, diagnostics, ref);
    if (compiled) out.push(compiled);
  }
  return out;
}

// ---------------------------------------------------------------------------
// FX presets
// ---------------------------------------------------------------------------

/** The id an FX preset's effect gets when it is applied: `${presetId}:${effectId}`. */
export function presetEffectId(presetId: string, effectId: string): string {
  return `${presetId}:${effectId}`;
}

const presetIdCache = new WeakMap<object, readonly string[]>();

/**
 * The presets whose **effects** one fixture's attribute values run (`kind: 'preset'`), in key
 * order: a reference that was unlinked from the effects is left out.
 */
export function presetIdsOf(values: AttributeValues): readonly string[] {
  const cached = presetIdCache.get(values);
  if (cached) return cached;
  const ids: string[] = [];
  for (const key in values) {
    const v = values[key];
    if (v?.kind === 'preset' && refGives(v, 'Effects') && !ids.includes(v.presetId))
      ids.push(v.presetId);
  }
  presetIdCache.set(values, ids);
  return ids;
}

export interface PresetEffect<T> {
  presetId: string;
  /** The preset's own effect instance (original id, targets as stored). */
  original: EffectInstance;
  /**
   * The effect as it runs: its id rewritten by {@link presetEffectId}, and an effect stored
   * without targets aimed at the fixtures that reference the preset.
   */
  effect: EffectInstance;
  /** For an effect stored without targets: the fixtures it was aimed at; else `undefined`. */
  fixtureIds: readonly string[] | undefined;
  /** The tag of the reference that pulled this preset in (nested presets inherit it). */
  tag: T;
}

/** Does an effect name its own targets (a group or fixtures)? */
export function hasOwnTargets(fx: Pick<EffectInstance, 'targets'>): boolean {
  return fx.targets.groupId !== undefined || (fx.targets.fixtureIds?.length ?? 0) > 0;
}

/** Does a preset hold an effect that follows the fixtures it is applied to (no own targets)? */
export function presetHasFollowingEffects(preset: Pick<Preset, 'effects'>): boolean {
  return (preset.effects ?? []).some((fx) => !hasOwnTargets(fx));
}

/**
 * Expand the effects of FX presets. `refs` maps each referenced preset id to a caller tag, in
 * first-reference order. Presets referenced by the values inside a preset are followed (each
 * preset expands once, which also stops cycles). Unknown presets are skipped silently: the
 * value resolver already reports dangling references. A preset's effects apply whenever it is
 * referenced, whatever its category. An effect with its own targets keeps them; one without
 * runs on the fixtures that reference the preset (`fixtures`, see {@link presetRefFixtures};
 * a nested preset gets the fixtures of the preset that holds it), and is left out when no
 * fixture does.
 */
export function expandPresetEffects<T>(
  refs: ReadonlyMap<string, T>,
  ctx: Pick<ProgramContext, 'presets'>,
  fixtures?: ReadonlyMap<string, readonly string[]>,
): PresetEffect<T>[] {
  const out: PresetEffect<T>[] = [];
  const visited = new Set<string>();
  const visit = (presetId: string, tag: T, inherited: readonly string[] | undefined): void => {
    if (visited.has(presetId)) return;
    visited.add(presetId);
    const preset = ctx.presets.get(presetId);
    if (!preset) return;
    const referencing = fixtures?.get(presetId) ?? inherited;
    for (const fx of preset.effects ?? []) {
      const id = presetEffectId(presetId, fx.id) as EffectInstance['id'];
      if (hasOwnTargets(fx)) {
        out.push({ presetId, original: fx, effect: { ...fx, id }, fixtureIds: undefined, tag });
      } else if (referencing && referencing.length > 0) {
        const fixtureIds = [...referencing] as FixtureId[];
        out.push({
          presetId,
          original: fx,
          effect: { ...fx, id, targets: { fixtureIds } },
          fixtureIds,
          tag,
        });
      }
    }
    const nested = (map: Record<string, AttributeValues | undefined>) => {
      for (const f in map) {
        const values = map[f];
        if (values) for (const id of presetIdsOf(values)) visit(id, tag, referencing);
      }
    };
    nested(preset.values.byFixture);
    nested(preset.values.byProfile);
  };
  for (const [id, tag] of refs) visit(id, tag, undefined);
  return out;
}

/** Preset ids referenced anywhere in a set of fixture values, in first-appearance order. */
export function presetRefsOf(
  values: FixtureValues | Record<string, AttributeValues>,
): Map<string, true> {
  const refs = new Map<string, true>();
  const own = values as Record<string, AttributeValues | undefined>;
  for (const f in own) {
    const v = own[f];
    if (v) for (const id of presetIdsOf(v)) refs.set(id, true);
  }
  return refs;
}

/**
 * The fixtures that reference each preset in a set of fixture values (directly, not through
 * another preset), in the order of the values: where an FX preset's untargeted effects run.
 */
export function presetRefFixtures(
  values: FixtureValues | Record<string, AttributeValues>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const own = values as Record<string, AttributeValues | undefined>;
  for (const f in own) {
    const v = own[f];
    if (!v) continue;
    for (const id of presetIdsOf(v)) {
      const list = out.get(id);
      if (list) list.push(f);
      else out.set(id, [f]);
    }
  }
  return out;
}

/** A cache key for {@link presetRefFixtures}: which presets, on which fixtures. */
export function presetFixturesKey(fixtures: ReadonlyMap<string, readonly string[]>): string {
  let key = '';
  for (const [id, list] of fixtures) key += `${id}=${list.join(',')};`;
  return key;
}

/**
 * Compile the effects of the FX presets referenced by `values` (programmer values). Use next
 * to `compileSlotValues` so a programmer `{ kind: 'preset' }` value of an FX preset also starts
 * the preset's effects.
 */
export function compilePresetEffects(
  values: FixtureValues,
  ctx: ProgramContext,
  diagnostics?: Diagnostic[],
  ref?: DiagnosticRef,
): ProgramEffect[] {
  const out: ProgramEffect[] = [];
  const fixtures = presetRefFixtures(values);
  for (const { effect } of expandPresetEffects(presetRefsOf(values), ctx, fixtures)) {
    const compiled = compileEffect(effect, ctx, diagnostics, ref);
    if (compiled) out.push(compiled);
  }
  return out;
}

/**
 * Memoises compiled effects by the original instance (and preset), so effects that track
 * unchanged through many cues compile once. Diagnostics are then reported once, for the first
 * cue that uses the effect.
 */
export class EffectCompileCache {
  private readonly cache = new WeakMap<EffectInstance, Map<string, ProgramEffect | null>>();

  compile(
    original: EffectInstance,
    presetId: string | null,
    ctx: ProgramContext,
    report: Reporter,
    ref: DiagnosticRef,
    /** The fixtures an untargeted preset effect runs on (part of the cache key). */
    fixtureIds?: readonly string[],
  ): ProgramEffect | null {
    const key = `${presetId ?? ''}|${fixtureIds?.join(',') ?? ''}`;
    let byKey = this.cache.get(original);
    if (!byKey) {
      byKey = new Map();
      this.cache.set(original, byKey);
    }
    if (byKey.has(key)) return byKey.get(key) ?? null;
    const fx: EffectInstance =
      presetId === null
        ? original
        : {
            ...original,
            id: presetEffectId(presetId, original.id) as EffectInstance['id'],
            ...(fixtureIds ? { targets: { fixtureIds: [...fixtureIds] as FixtureId[] } } : {}),
          };
    const compiled = compileEffectWith(fx, ctx, report, ref);
    byKey.set(key, compiled);
    return compiled;
  }
}
