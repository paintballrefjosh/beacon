import {
  EFFECT_KINDS,
  EFFECT_OVERLAP_RATES,
  GROUPING_DIRECTIONS,
  POSITION_SHAPES,
  WAVEFORMS,
  attributeCategory,
  bakePhases,
  bakeSpatialTurns,
  bakeTurns,
  effectEntryValue,
  effectInstanceSchema,
  newId,
  parseAttributeKey,
  passRate,
  turnPosition,
} from '@beacon/core';
import type {
  AttributeCategory,
  ColorIntent,
  EffectId,
  EffectInstance,
  EffectOverlapSetting,
  EffectRate,
  Fixture,
  FixtureId,
  FixtureProfile,
  ProgramEffect,
} from '@beacon/core';
import { intentFromSrgb, linearToSrgbByte, parseHex } from './color-math.js';

// The Effects editor's model (SPEC §6): an editable draft that round-trips to an
// `EffectInstance`, validation, and the maths of the live preview. The preview builds the same
// kind of compiled effect the server compiles (`ProgramEffect`) and evaluates it with the shared
// evaluator (`effectEntryValue`) and the shared phase baking (`bakePhases`), so what the editor
// draws is what the fixtures do.

export type EffectKind = (typeof EFFECT_KINDS)[number];
export type Waveform = (typeof WAVEFORMS)[number];
export type PositionShape = (typeof POSITION_SHAPES)[number];
export type GroupingDirection = (typeof GROUPING_DIRECTIONS)[number];

export { EFFECT_KINDS, EFFECT_OVERLAP_RATES, GROUPING_DIRECTIONS, POSITION_SHAPES, WAVEFORMS };

/** Waveforms that use the duty setting. */
export const DUTY_WAVEFORMS: readonly Waveform[] = ['square', 'step'];
/** Multipliers offered next to the free input (cycles per beat). */
export const RATE_MULTIPLIERS = [0.25, 0.5, 1, 2, 4] as const;
/** Categories an effect can drive as a whole (the Control category has nothing to modulate). */
export const FX_CATEGORIES: readonly AttributeCategory[] = [
  'Intensity',
  'Color',
  'Position',
  'Beam',
];

/** All editable fields of an effect, always fully populated; see {@link draftToEffect}. */
export interface EffectDraft {
  id: string;
  name: string;
  kind: EffectKind;
  /** A whole category or an explicit attribute list (waveform and spatial effects). */
  attributes: AttributeCategory | string[];
  waveform: Waveform;
  shape: PositionShape;
  colors: ColorIntent[];
  rate: EffectRate;
  size: number;
  offset: number;
  mode: 'relative' | 'absolute';
  phase: { start: number; spreadDeg: number };
  grouping: { blocks: number; wings: number; direction: GroupingDirection };
  /** The fixtures take turns (instead of the spread, or the width of a spatial effect). */
  overlap: EffectOverlapSetting | undefined;
  /** Square/step duty, or a chase's hold (1 = solid steps). `undefined` = the server default. */
  duty: number | undefined;
  fadeInSec: number;
  fadeOutSec: number;
  spatial: { axis: 'x' | 'y' | 'radial'; widthM: number };
}

export const newEffectId = (): string => newId<EffectId>();

/** A new effect with sensible defaults for `kind`: a sine pulse on intensity, unison. */
export function newDraft(kind: EffectKind = 'waveform'): EffectDraft {
  return {
    id: newEffectId(),
    name: '',
    kind,
    attributes:
      kind === 'position-shape' ? 'Position' : kind === 'color-chase' ? 'Color' : 'Intensity',
    waveform: 'sine',
    shape: 'circle',
    colors: [hexIntent('#ff0000'), hexIntent('#0000ff')],
    rate: { mode: 'tempo', multiplier: 1 },
    size: kind === 'position-shape' ? 0.4 : 1,
    offset: 0,
    mode: kind === 'waveform' || kind === 'spatial' ? 'absolute' : 'relative',
    phase: { start: 0, spreadDeg: kind === 'waveform' ? 0 : 360 },
    grouping: { blocks: 1, wings: 1, direction: 'forward' },
    overlap: undefined,
    duty: kind === 'color-chase' ? 1 : undefined,
    fadeInSec: 0,
    fadeOutSec: 0,
    spatial: { axis: 'x', widthM: 4 },
  };
}

/** A color intent (linear, no white boost) for a `#rrggbb` swatch. */
export function hexIntent(hex: string): ColorIntent {
  const rgb = parseHex(hex) ?? [255, 255, 255];
  return { ...intentFromSrgb(rgb), whiteBoost: false };
}

/** The quick-add effects of the Programmer's Effects section. */
export const QUICK_EFFECTS = ['intensityPulse', 'rainbowChase', 'circle'] as const;
export type QuickEffect = (typeof QUICK_EFFECTS)[number];

export const RAINBOW = [
  '#ff0000',
  '#ff8a00',
  '#ffe600',
  '#18d33a',
  '#00e5ff',
  '#1f3cff',
  '#ff00cc',
] as const;

/** The draft a quick-add button opens in the editor. `name` is filled in by the caller. */
export function quickDraft(key: QuickEffect): EffectDraft {
  switch (key) {
    case 'intensityPulse':
      return { ...newDraft('waveform'), waveform: 'sine', mode: 'absolute', size: 1, offset: 0 };
    case 'rainbowChase':
      return {
        ...newDraft('color-chase'),
        colors: RAINBOW.map(hexIntent),
        rate: { mode: 'tempo', multiplier: 0.25 },
        duty: 1,
      };
    case 'circle':
      return {
        ...newDraft('position-shape'),
        shape: 'circle',
        rate: { mode: 'tempo', multiplier: 0.25 },
        size: 0.4,
      };
  }
}

// ---- draft <-> EffectInstance ---------------------------------------------------------------

export type EffectTargets = EffectInstance['targets'];

/**
 * The draft of an effect (every optional field filled in with the editor's default). Targets
 * are not part of the draft: they come from the selection when the effect is applied.
 */
export function effectToDraft(
  effect: Omit<EffectInstance, 'targets' | 'id' | 'name'> & {
    id?: string | undefined;
    name?: string | undefined;
    targets?: EffectTargets | undefined;
  },
): EffectDraft {
  const base = newDraft(effect.kind);
  const spatial = effect.spatial ?? base.spatial;
  return {
    ...base,
    id: effect.id ?? base.id,
    name: effect.name ?? '',
    attributes: Array.isArray(effect.attributes) ? [...effect.attributes] : effect.attributes,
    waveform: effect.waveform ?? base.waveform,
    shape: effect.shape ?? base.shape,
    colors: effect.colors ? effect.colors.map((c) => ({ ...c })) : base.colors,
    rate: { ...effect.rate },
    size: effect.size,
    offset: effect.offset,
    mode: effect.mode,
    phase: { ...effect.phase },
    grouping: { ...effect.grouping },
    overlap: effect.overlap ? { ...effect.overlap } : undefined,
    duty: effect.duty,
    fadeInSec: effect.fadeInSec ?? 0,
    fadeOutSec: effect.fadeOutSec ?? 0,
    spatial: { axis: spatial.axis, widthM: spatial.widthM },
  };
}

/**
 * The `EffectInstance` a draft stands for: only the fields of its kind are included (a
 * position-shape effect has no waveform, colors or spatial settings), and `attributes` is the
 * category that kind drives.
 */
export function draftToEffect(draft: EffectDraft, targets: EffectTargets): EffectInstance {
  return effectInstanceSchema.parse(draftToRaw(draft, targets));
}

/** The object {@link draftToEffect} validates (so validation can report instead of throw). */
function draftToRaw(draft: EffectDraft, targets: EffectTargets): Record<string, unknown> {
  const effect: Record<string, unknown> = {
    id: draft.id,
    name: draft.name.trim(),
    targets,
    kind: draft.kind,
    attributes:
      draft.kind === 'position-shape'
        ? 'Position'
        : draft.kind === 'color-chase'
          ? 'Color'
          : Array.isArray(draft.attributes)
            ? [...draft.attributes]
            : draft.attributes,
    rate: { ...draft.rate },
    size: draft.size,
    offset: draft.offset,
    mode: draft.kind === 'color-chase' ? 'absolute' : draft.mode,
    phase: { ...draft.phase },
    grouping: { ...draft.grouping },
  };
  if (draft.kind === 'waveform' || draft.kind === 'spatial') effect['waveform'] = draft.waveform;
  if (draft.kind === 'position-shape') effect['shape'] = draft.shape;
  if (draft.kind === 'color-chase') effect['colors'] = draft.colors.map((c) => ({ ...c }));
  if (draft.kind === 'spatial') effect['spatial'] = { ...draft.spatial };
  if (draft.overlap) effect['overlap'] = { ...draft.overlap };
  const usesDuty =
    draft.kind === 'color-chase' ||
    ((draft.kind === 'waveform' || draft.kind === 'spatial') &&
      DUTY_WAVEFORMS.includes(draft.waveform));
  if (usesDuty && draft.duty !== undefined) effect['duty'] = draft.duty;
  if (draft.fadeInSec !== 0) effect['fadeInSec'] = draft.fadeInSec;
  if (draft.fadeOutSec !== 0) effect['fadeOutSec'] = draft.fadeOutSec;
  return effect;
}

// ---- validation -----------------------------------------------------------------------------

/** The settings of the editor a problem can be reported for (also the `fx.errors.*` keys). */
export const DRAFT_FIELDS = [
  'name',
  'attributes',
  'waveform',
  'shape',
  'colors',
  'rate',
  'size',
  'offset',
  'phase',
  'grouping',
  'overlap',
  'duty',
  'fadeInSec',
  'fadeOutSec',
  'spatial',
] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number] | 'invalid';

export interface DraftIssue {
  field: DraftField;
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set(DRAFT_FIELDS);

/**
 * What is wrong with a draft, one entry per field. The rules are the effect schema's, plus a
 * non-empty name and a non-empty explicit attribute list.
 */
export function validateDraft(draft: EffectDraft): DraftIssue[] {
  const fields = new Set<DraftField>();
  if (draft.name.trim() === '') fields.add('name');
  if (
    Array.isArray(draft.attributes) &&
    draft.attributes.length === 0 &&
    draft.kind !== 'position-shape' &&
    draft.kind !== 'color-chase'
  ) {
    fields.add('attributes');
  }
  // A placeholder target: targets are checked where the effect is applied.
  const placeholder = { fixtureIds: [newId<FixtureId>()] };
  const parsed = effectInstanceSchema.safeParse(draftToRaw(draft, placeholder));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? 'invalid');
      fields.add(KNOWN_FIELDS.has(field) ? (field as DraftField) : 'invalid');
    }
  }
  return [...fields].map((field) => ({ field }));
}

// ---- display helpers ------------------------------------------------------------------------

const FRACTIONS: Readonly<Record<number, string>> = { 0.125: '⅛', 0.25: '¼', 0.5: '½' };

/** `¼×`, `½×`, `1×`, `2×`, `1.5×`: a tempo multiplier as text. */
export function formatMultiplier(multiplier: number): string {
  const fraction = FRACTIONS[multiplier];
  return `${fraction ?? String(Math.round(multiplier * 1000) / 1000)}×`;
}

/** A rate as short text ("½× beat", "120 BPM"). `beat` is the translated word. */
export function formatRate(rate: EffectRate, beat: string): string {
  return rate.mode === 'hz'
    ? `${Math.round(rate.hz * 6000) / 100} BPM`
    : `${formatMultiplier(rate.multiplier)} ${beat}`;
}

// ---- attributes of a selection --------------------------------------------------------------

export interface AttributeChoices {
  /** Categories at least one selected fixture has an attribute in. */
  categories: AttributeCategory[];
  /** Attribute names (cells folded) of the selected fixtures that can be modulated. */
  attributes: { name: string; category: AttributeCategory }[];
}

/**
 * What the selected fixtures offer an effect to drive. Attributes whose channel is a set of
 * discrete capabilities (a gobo or color wheel selector) are left out: they cannot be modulated
 * (the compiler skips such snap slots).
 */
export function attributeChoices(
  fixtures: readonly Fixture[],
  profiles: ReadonlyMap<string, FixtureProfile>,
): AttributeChoices {
  const byName = new Map<string, AttributeCategory>();
  for (const fixture of fixtures) {
    const profile = profiles.get(fixture.profileId);
    const mode = profile?.modes.find((m) => m.id === fixture.modeId);
    for (const channel of mode?.channels ?? []) {
      const { attribute } = parseAttributeKey(channel.attribute);
      const discrete = (channel.capabilities ?? []).some(
        (c) => c.kind === 'slot' || c.kind === 'open' || c.kind === 'strobe',
      );
      if (discrete) continue;
      byName.set(attribute, attributeCategory(attribute));
    }
  }
  const attributes = [...byName].map(([name, category]) => ({ name, category }));
  attributes.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  const categories = FX_CATEGORIES.filter((c) => attributes.some((a) => a.category === c));
  return { categories, attributes };
}

// ---- preview maths --------------------------------------------------------------------------

/** One fixture of the preview: its position matters for spatial effects only. */
export interface PreviewFixture {
  id: string;
  label: string;
  position?: { x: number; y: number; z: number };
}

/** The wrap the compiler applies to a phase: 0..1, in float32, never exactly 1. */
function wrap01(x: number): number {
  const w = Math.fround(x - Math.floor(x));
  return w >= 1 || Number.isNaN(w) ? 0 : w;
}

/** Distance along the axis of a spatial effect in metres, negated for `direction: 'reverse'`. */
function spatialDistance(
  { position }: Pick<PreviewFixture, 'position'>,
  draft: Pick<EffectDraft, 'spatial' | 'grouping'>,
): number {
  const p = position ?? { x: 0, y: 0, z: 0 };
  const axis = draft.spatial.axis;
  const d = axis === 'x' ? p.x : axis === 'y' ? p.y : Math.hypot(p.x, p.y);
  return draft.grouping.direction === 'reverse' ? -d : d;
}

/** Phases of spatial effects (the compiler's formula): `start / 360 + d / widthM`. */
export function spatialPhases(
  fixtures: readonly Pick<PreviewFixture, 'position'>[],
  draft: Pick<EffectDraft, 'phase' | 'spatial' | 'grouping'>,
): number[] {
  const start = draft.phase.start / 360;
  return fixtures.map((fixture) =>
    wrap01(start + spatialDistance(fixture, draft) / draft.spatial.widthM),
  );
}

/** The turns of a draft with Overlap, as the compiler bakes them; else `null`. */
function draftTurns(draft: EffectDraft, fixtures: readonly Pick<PreviewFixture, 'position'>[]) {
  if (!draft.overlap) return null;
  if (draft.kind === 'spatial') {
    return bakeSpatialTurns(
      fixtures.map((fixture) => spatialDistance(fixture, draft)),
      draft.phase.start,
      draft.overlap.amount,
    );
  }
  return bakeTurns(fixtures.length, draft.phase.start, draft.grouping, draft.overlap.amount);
}

/**
 * How the draft's fixtures wait (`ProgramEffect.waitLow`): at the low end when it swings the
 * intensity only (1), easing in and out of their turn when it moves pan and tilt only (2).
 */
function waitOf(draft: EffectDraft): 0 | 1 | 2 {
  if (draft.kind === 'position-shape') return 2;
  if (draft.kind === 'color-chase') return 0;
  const { attributes } = draft;
  const only = (category: string) =>
    Array.isArray(attributes)
      ? attributes.length > 0 && attributes.every((a) => attributeCategory(a) === category)
      : attributes === category;
  return only('Intensity') ? 1 : only('Position') ? 2 : 0;
}

/** Phases of the draft's fixtures (the same numbers the compiler bakes). */
export function draftPhases(
  draft: EffectDraft,
  fixtures: readonly Pick<PreviewFixture, 'position'>[],
): number[] {
  const turns = draftTurns(draft, fixtures);
  if (turns) return turns.phases;
  return draft.kind === 'spatial'
    ? spatialPhases(fixtures, draft)
    : bakePhases(fixtures.length, draft.phase, draft.grouping);
}

/** Entries per fixture in the preview's compiled effect: 1 level, 2 for pan/tilt, 3 for r/g/b. */
const ENTRIES = { waveform: 1, spatial: 1, 'position-shape': 2, 'color-chase': 3 } as const;

/** Random waveform curves span this many cycles so that the held steps show. */
export const RANDOM_SPAN = 8;

export interface PreviewModel {
  kind: EffectKind;
  /** The compiled effect: `dots * perDot` entries. */
  fx: ProgramEffect;
  dots: number;
  perDot: number;
  /** Baked phase (cycles, 0..1) of each fixture. */
  phases: number[];
  /** Cycles the curve spans (8 for `random`, else 1). */
  span: number;
}

/**
 * Compile a draft for the preview, the way the server compiles it for the fixtures: the same
 * baked phases, one entry per fixture and channel. The underlying value (`base`) of relative
 * effects is taken as 0.5, so a relative effect shows its swing around the middle.
 */
export function buildPreviewModel(
  draft: EffectDraft,
  fixtures: readonly PreviewFixture[],
): PreviewModel {
  const dots = fixtures.length;
  const perDot = ENTRIES[draft.kind];
  const phases = draftPhases(draft, fixtures);
  const turns = draftTurns(draft, fixtures);
  const entries = dots * perDot;
  const chase = draft.kind === 'color-chase';
  const steps = chase ? draft.colors.length : 0;
  const entryPhases = new Float32Array(entries);
  const roles = new Uint8Array(entries);
  const stepValues = new Float32Array(chase ? entries * steps : 0);
  for (let i = 0; i < dots; i++) {
    for (let c = 0; c < perDot; c++) {
      const e = i * perDot + c;
      entryPhases[e] = phases[i] as number;
      if (draft.kind === 'position-shape') roles[e] = c === 0 ? 1 : 2;
      if (chase) {
        for (let s = 0; s < steps; s++) {
          const color = draft.colors[s] as ColorIntent;
          stepValues[e * steps + s] = c === 0 ? color.r : c === 1 ? color.g : color.b;
        }
      }
    }
  }
  const duty = draft.duty;
  const fx: ProgramEffect = {
    id: draft.id,
    kind: draft.kind === 'position-shape' ? 'shape' : chase ? 'chase' : 'waveform',
    waveform: Math.max(0, WAVEFORMS.indexOf(draft.waveform)) as ProgramEffect['waveform'],
    shape: Math.max(0, POSITION_SHAPES.indexOf(draft.shape)) as ProgramEffect['shape'],
    rate: passRate(draft.rate, draft.overlap?.per ?? 'cycle', turns?.turns ?? 1),
    size: draft.size,
    offset: draft.offset,
    mode: chase ? 'absolute' : draft.mode,
    duty: duty ?? 0.5,
    fadeInSec: draft.fadeInSec,
    fadeOutSec: draft.fadeOutSec,
    slots: new Int32Array(entries),
    phases: entryPhases,
    ...(turns && turns.window < 1
      ? {
          window: turns.window,
          waitLow: new Uint8Array(entries).fill(waitOf(draft)),
        }
      : {}),
    roles,
    steps,
    stepValues,
    stepFade: chase && duty !== undefined ? 1 - duty : 0,
  };
  const randomSpan =
    (draft.kind === 'waveform' || draft.kind === 'spatial') && draft.waveform === 'random';
  return { kind: draft.kind, fx, dots, perDot, phases, span: randomSpan ? RANDOM_SPAN : 1 };
}

/** What one fixture is doing at one moment of the preview. */
export interface PreviewDot {
  index: number;
  /** The baked phase of the fixture. */
  phase: number;
  /** Overlap: the fixture waits for its turn. */
  waiting?: boolean;
  /** Position along the curve (0..1 of the curve's span). */
  x: number;
  /** Waveform level, or the pan of a position shape. 0..1. */
  value: number;
  /** Tilt of a position shape. */
  tilt?: number;
  /** Linear color of a chase. */
  rgb?: [number, number, number];
}

const BASE = 0.5;

/** Evaluate the preview at `cycles` elapsed cycles (see `effectCycles`): one dot per fixture. */
export function evaluatePreview(model: PreviewModel, cycles: number): PreviewDot[] {
  const { fx, perDot, span } = model;
  const out: PreviewDot[] = [];
  for (let i = 0; i < model.dots; i++) {
    const phase = model.phases[i] as number;
    const raw = cycles + phase;
    // With Overlap the curve is one turn, and a fixture that waits stands at its start.
    const turn = fx.window !== undefined ? turnPosition(raw, fx.window) : null;
    const position =
      turn !== null ? Math.max(0, turn) / span : (((raw % span) + span) % span) / span;
    const waiting = turn !== null && turn < 0 ? { waiting: true } : {};
    const e = i * perDot;
    if (model.kind === 'color-chase') {
      const r = effectEntryValue(fx, e, cycles, 0);
      const g = effectEntryValue(fx, e + 1, cycles, 0);
      const b = effectEntryValue(fx, e + 2, cycles, 0);
      out.push({
        index: i,
        phase,
        ...waiting,
        x: position,
        value: Math.max(r, g, b),
        rgb: [r, g, b],
      });
    } else if (model.kind === 'position-shape') {
      out.push({
        index: i,
        phase,
        ...waiting,
        x: position,
        value: effectEntryValue(fx, e, cycles, BASE),
        tilt: effectEntryValue(fx, e + 1, cycles, BASE),
      });
    } else {
      out.push({
        index: i,
        phase,
        ...waiting,
        x: position,
        value: effectEntryValue(fx, e, cycles, BASE),
      });
    }
  }
  return out;
}

/** A one-entry copy of the effect with no phase: the curve the fixtures are walking along. */
function curveEffect(model: PreviewModel, perDot: number): ProgramEffect {
  // The curve is one turn: no waiting.
  const { window: _window, waitLow: _waitLow, ...fx } = model.fx;
  const steps = fx.steps;
  return {
    ...fx,
    slots: new Int32Array(perDot),
    phases: new Float32Array(perDot),
    roles: Uint8Array.from({ length: perDot }, (_, c) =>
      model.kind === 'position-shape' ? c + 1 : 0,
    ),
    stepValues:
      steps > 0
        ? Float32Array.from({ length: perDot * steps }, (_, k) => fx.stepValues[k] as number)
        : new Float32Array(0),
  };
}

/** The curve of a waveform (or spatial) effect: `n + 1` levels from x = 0 to 1 of the span. */
export function sampleCurve(model: PreviewModel, n = 96): number[] {
  const fx = curveEffect(model, 1);
  const out: number[] = [];
  for (let k = 0; k <= n; k++) {
    out.push(effectEntryValue(fx, 0, (k / n) * model.span, BASE));
  }
  return out;
}

/** The pan/tilt path of a position shape over one cycle (`n + 1` points, closed). */
export function sampleShape(model: PreviewModel, n = 96): { pan: number; tilt: number }[] {
  const fx = curveEffect(model, 2);
  const out: { pan: number; tilt: number }[] = [];
  for (let k = 0; k <= n; k++) {
    out.push({
      pan: effectEntryValue(fx, 0, k / n, BASE),
      tilt: effectEntryValue(fx, 1, k / n, BASE),
    });
  }
  return out;
}

/** The color along one cycle of a chase (`n` samples), as sRGB bytes. */
export function sampleChase(model: PreviewModel, n = 96): [number, number, number][] {
  const fx = curveEffect(model, 3);
  const out: [number, number, number][] = [];
  for (let k = 0; k < n; k++) {
    const x = (k + 0.5) / n;
    out.push([
      linearToSrgbByte(effectEntryValue(fx, 0, x, 0)),
      linearToSrgbByte(effectEntryValue(fx, 1, x, 0)),
      linearToSrgbByte(effectEntryValue(fx, 2, x, 0)),
    ]);
  }
  return out;
}

/** `rgb()` text of a linear color, for drawing. */
export function linearCss(rgb: readonly [number, number, number]): string {
  return `rgb(${linearToSrgbByte(rgb[0])}, ${linearToSrgbByte(rgb[1])}, ${linearToSrgbByte(rgb[2])})`;
}

/** `#rrggbb` of a color intent (for the swatches of the color list). */
export function intentHex(color: Pick<ColorIntent, 'r' | 'g' | 'b'>): string {
  const byte = (v: number) => linearToSrgbByte(v).toString(16).padStart(2, '0');
  return `#${byte(color.r)}${byte(color.g)}${byte(color.b)}`;
}
