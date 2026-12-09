import type {
  AttributeValue,
  AttributeValues,
  Cue,
  Cuelist,
  EffectInstance,
} from '../schemas/index.js';
import type { Diagnostic } from './diagnostics.js';
import { compileEffectWith, expandPresetEffects } from './fx-compile.js';
import type { ProgramEffect } from './types.js';
import { resolveFixtureInto } from './values.js';
import type { ProgramContext } from './values.js';

/**
 * Cue resolution (SPEC §5.2). Turns a cuelist's stored cues (blocked = a complete look,
 * tracking = only changes) into the full attribute look of every cue, with the source of
 * each value. All cues are computed in a single O(total entries) pass.
 *
 * Output objects are plain JSON-friendly data, but records are **shared** between cues where
 * nothing changed (structural sharing), so treat results as read-only.
 */

/** Where a resolved value comes from, for the cue sheet's recorded/tracked coloring. */
export type LookSource =
  { kind: 'recorded' } | { kind: 'tracked'; cueId: string; cueNumber: string };

export interface LookEntry {
  value: AttributeValue;
  source: LookSource;
}

/** Attribute key (`Dimmer`, `ColorAdd_R.3`) → entry, for one fixture. */
export type FixtureLook = Record<string, LookEntry>;

/** Fixture id → attribute key → entry: the full resolved look of one cue. */
export type CueLook = Record<string, FixtureLook>;

/** The cue fields resolution needs. */
export type ResolvableCue = Pick<Cue, 'id' | 'number' | 'mode' | 'values'> &
  Partial<Pick<Cue, 'effects' | 'stopEffects'>>;
export type ResolvableCuelist = Pick<Cuelist, 'id' | 'unrecordedFixtures'> & {
  cues: readonly ResolvableCue[];
};

/**
 * An effect that runs in a cue. `presetId` is set for effects that come from an FX preset the
 * cue's values reference (id `presetId:effectId`); `source` says where the effect (or the
 * reference to the preset) was recorded.
 */
export interface ResolvedEffect {
  effect: EffectInstance;
  source: LookSource;
  presetId?: string;
}

export interface ResolvedCue {
  cueId: string;
  cueNumber: string;
  /** Index in the cuelist. */
  index: number;
  /** The cue's look: blocked = exactly its own values; tracking = previous look + own values. */
  look: CueLook;
  /**
   * The cue's own effects (SPEC §6), same rules as the look: blocked = exactly its own effects
   * (`recorded`); tracking = the previous cue's effects (`tracked`) with its own added by effect
   * id (an own effect with the same id replaces the tracked one in place). A tracking cue stops
   * inherited effects with `stopEffects` (applied before its own effects are added, so an own
   * effect with a stopped id still runs); a blocked cue ignores `stopEffects`. FX preset
   * effects are not included here (they need the show's presets): see
   * {@link ResolvedCueState.effects}.
   */
  effects: ResolvedEffect[];
  /**
   * Fixtures that appear somewhere in the cuelist but not in this cue's look and are released
   * (`unrecordedFixtures: 'release'`, or `'hold'` with nothing yet to hold).
   */
  released: string[];
  /**
   * With `unrecordedFixtures: 'hold'`: fixtures not in this cue's look that keep the value they
   * had in the previous cue (itself possibly held). Always `{}` for `'release'`.
   */
  held: CueLook;
}

export interface ResolvedCuelist {
  cuelistId: string;
  cues: ResolvedCue[];
  /** Every fixture with recorded values in any cue, in first-appearance order. */
  fixtureIds: string[];
}

export interface ResolveCuelistOptions {
  /** Resolve only cues `0..upTo` (inclusive). Default: all. */
  upTo?: number;
  /** Compute `released`/`held` (default true). The compiler turns this off. */
  unrecorded?: boolean;
}

const RECORDED: LookSource = { kind: 'recorded' };

interface Rec {
  entries: FixtureLook;
  /** Whether `entries` still contains `recorded` sources (needs converting when carried on). */
  hasRecorded: boolean;
}

/**
 * Resolve every cue of a cuelist (cues must be in cue-number order).
 *
 * Blocked cue: its own values only (all `recorded`). Tracking cue: the previous cue's look
 * overlaid with its own values; carried values are `tracked` from the cue that recorded them.
 * A tracking cue at the start of the list, or right after a blocked cue, simply starts from
 * that cue's look (the start of the list is an empty look).
 */
export function resolveCuelist(
  cuelist: ResolvableCuelist,
  options: ResolveCuelistOptions = {},
): ResolvedCuelist {
  const cues = cuelist.cues;
  const last = Math.min(options.upTo ?? cues.length - 1, cues.length - 1);
  const wantUnrecorded = options.unrecorded ?? true;

  const fixtureIds: string[] = [];
  if (wantUnrecorded) {
    const seen = new Set<string>();
    for (const cue of cues) {
      const cueValues = cue.values as Record<string, AttributeValues | undefined>;
      for (const f in cueValues) {
        if (seen.has(f) || !hasKeys(cueValues[f])) continue;
        seen.add(f);
        fixtureIds.push(f);
      }
    }
  }

  const out: ResolvedCue[] = [];
  let state = new Map<string, Rec>();
  let prevLook: CueLook = {};
  let prevHeld: CueLook = {};
  let prevTracked: LookSource | undefined;
  let fxState = new Map<string, ResolvedEffect>();

  for (let i = 0; i <= last; i++) {
    const cue = cues[i];
    if (!cue) break;
    if (cue.mode === 'blocked') {
      state = new Map();
      fxState = new Map();
    } else if (prevTracked) {
      const carried = new Map<string, ResolvedEffect>();
      for (const [id, e] of fxState) {
        carried.set(id, e.source.kind === 'recorded' ? { ...e, source: prevTracked } : e);
      }
      fxState = carried;
      // Convert values recorded in the previous cue into "tracked from that cue".
      for (const [f, rec] of state) {
        if (!rec.hasRecorded) continue;
        const entries: FixtureLook = {};
        for (const k in rec.entries) {
          const e = rec.entries[k] as LookEntry;
          entries[k] = e.source.kind === 'recorded' ? { value: e.value, source: prevTracked } : e;
        }
        state.set(f, { entries, hasRecorded: false });
      }
    }
    const cueValues = cue.values as Record<string, AttributeValues | undefined>;
    for (const f in cueValues) {
      const own = cueValues[f];
      if (!own) continue;
      let entries: FixtureLook | undefined;
      for (const k in own) {
        entries ??= { ...(state.get(f)?.entries ?? {}) };
        entries[k] = { value: own[k] as AttributeValue, source: RECORDED };
      }
      if (entries) state.set(f, { entries, hasRecorded: true });
    }

    if (cue.mode !== 'blocked') for (const id of cue.stopEffects ?? []) fxState.delete(id);
    for (const fx of cue.effects ?? []) fxState.set(fx.id, { effect: fx, source: RECORDED });

    const look: CueLook = {};
    for (const [f, rec] of state) look[f] = rec.entries;

    const released: string[] = [];
    const held: CueLook = {};
    if (wantUnrecorded) {
      const hold = cuelist.unrecordedFixtures === 'hold';
      for (const f of fixtureIds) {
        if (Object.hasOwn(look, f)) continue;
        const previous = hold ? (prevLook[f] ?? prevHeld[f]) : undefined;
        if (previous) held[f] = previous;
        else released.push(f);
      }
    }

    out.push({
      cueId: cue.id,
      cueNumber: cue.number,
      index: i,
      look,
      effects: [...fxState.values()],
      released,
      held,
    });
    prevLook = look;
    prevHeld = held;
    prevTracked = { kind: 'tracked', cueId: cue.id, cueNumber: cue.number };
  }

  return { cuelistId: cuelist.id, cues: out, fixtureIds };
}

/**
 * The same tracking/blocked resolution as {@link resolveCuelist} but without sources: each
 * cue maps fixture id to plain attribute values. Blocked cues return their own value objects
 * unchanged and tracking cues copy only the fixtures they touch, so this is the cheap path the
 * compiler uses. Results share objects with the input and with each other: read-only.
 */
export function resolveCuelistValues(cuelist: ResolvableCuelist): FixtureValuesLike[] {
  const out: FixtureValuesLike[] = [];
  let state: Record<string, AttributeValues> = {};
  for (const cue of cuelist.cues) {
    const own = cue.values as Record<string, AttributeValues | undefined>;
    if (cue.mode === 'blocked') {
      state = {};
      for (const f in own) {
        const values = own[f];
        if (hasKeys(values)) state[f] = values as AttributeValues;
      }
    } else {
      state = { ...state };
      for (const f in own) {
        const values = own[f];
        if (!hasKeys(values)) continue;
        const previous = state[f];
        state[f] = previous ? { ...previous, ...values } : (values as AttributeValues);
      }
    }
    out.push(state);
  }
  return out;
}

/**
 * The same tracking/blocked resolution for effects, without sources: each cue maps to the
 * effect instances running in it (own effects, plus tracked ones for tracking cues, by id,
 * minus the ones a tracking cue stops with `stopEffects`).
 */
export function resolveCuelistEffects(cuelist: ResolvableCuelist): EffectInstance[][] {
  const out: EffectInstance[][] = [];
  let state = new Map<string, EffectInstance>();
  for (const cue of cuelist.cues) {
    if (cue.mode === 'blocked') state = new Map<string, EffectInstance>();
    else {
      state = new Map(state);
      for (const id of cue.stopEffects ?? []) state.delete(id);
    }
    for (const fx of cue.effects ?? []) state.set(fx.id, fx);
    out.push([...state.values()]);
  }
  return out;
}

/** Fixture id → attribute values. */
export type FixtureValuesLike = Record<string, AttributeValues>;

function hasKeys(o: object | undefined): boolean {
  if (!o) return false;
  for (const _ in o) return true;
  return false;
}

/** Entries → plain attribute values (drops sources). */
export function lookToValues(look: FixtureLook): AttributeValues {
  const values: AttributeValues = {};
  for (const k in look) values[k] = (look[k] as LookEntry).value;
  return values;
}

/** The resolved state of one cue: the look plus numeric slot values (SPEC §5.4). */
export interface ResolvedCueState {
  cueId: string;
  cueNumber: string;
  cueIndex: number;
  /** Full attribute look with sources. */
  look: CueLook;
  /** Normalized slot values (slot key `${fixtureId}/${attrKey}` → 0..1) of the look's fixtures. */
  slotValues: Record<string, number>;
  /**
   * Effects running in this cue: effects of FX presets referenced by the look first (each with
   * the source of the reference, `presetId` set), then the cue's own and tracked effects.
   */
  effects: ResolvedEffect[];
  /** `effects` compiled against the show's slot layout (what the engine plays). */
  programEffects: ProgramEffect[];
  /** Fixtures in the cuelist but not in this cue that are released (see {@link ResolvedCue}). */
  released: string[];
  /** Fixtures held from the previous cue (`unrecordedFixtures: 'hold'`), with their entries. */
  held: CueLook;
  /** Slot values of the held fixtures. */
  heldSlotValues: Record<string, number>;
  diagnostics: Diagnostic[];
}

function slotValuesOf(
  look: CueLook,
  ctx: ProgramContext,
  cuelistId: string,
  cueId: string,
  diagnostics: Diagnostic[],
): Record<string, number> {
  const out: Record<string, number> = {};
  const sink = {
    set(slot: number, value: number) {
      const s = ctx.slots[slot];
      if (s) out[s.key] = value;
    },
  };
  for (const fixtureId in look) {
    resolveFixtureInto(
      sink,
      fixtureId,
      lookToValues(look[fixtureId] as FixtureLook),
      ctx,
      (d) => diagnostics.push(d),
      { cuelistId, cueId },
    );
  }
  return out;
}

/**
 * Resolve one cue for Preview / `GET /cuelists/{id}/cues/{cueId}/state`: the look with
 * sources, the numeric slot values, and released/held fixtures. Returns `undefined` when the
 * cue is not in the cuelist.
 */
export function resolveCueState(
  cuelist: ResolvableCuelist,
  cueId: string,
  ctx: ProgramContext,
): ResolvedCueState | undefined {
  const index = cuelist.cues.findIndex((c) => c.id === cueId);
  if (index < 0) return undefined;
  const resolved = resolveCuelist(cuelist, { upTo: index }).cues[index];
  if (!resolved) return undefined;
  const diagnostics: Diagnostic[] = [];
  const refs = new Map<string, LookSource>();
  const fixtures = new Map<string, string[]>();
  for (const f in resolved.look) {
    const fixtureLook = resolved.look[f] as FixtureLook;
    for (const k in fixtureLook) {
      const e = fixtureLook[k] as LookEntry;
      if (e.value.kind !== 'preset') continue;
      const id = e.value.presetId;
      if (!refs.has(id)) refs.set(id, e.source);
      const list = fixtures.get(id) ?? [];
      if (!list.includes(f)) list.push(f);
      fixtures.set(id, list);
    }
  }
  const effects: ResolvedEffect[] = [
    ...expandPresetEffects(refs, ctx, fixtures).map((p) => ({
      effect: p.effect,
      source: p.tag,
      presetId: p.presetId,
    })),
    ...resolved.effects,
  ];
  const ref = { cuelistId: cuelist.id, cueId };
  const programEffects: ProgramEffect[] = [];
  for (const e of effects) {
    const compiled = compileEffectWith(e.effect, ctx, (d) => diagnostics.push(d), ref);
    if (compiled) programEffects.push(compiled);
  }
  return {
    cueId: resolved.cueId,
    cueNumber: resolved.cueNumber,
    cueIndex: index,
    look: resolved.look,
    effects,
    programEffects,
    slotValues: slotValuesOf(resolved.look, ctx, cuelist.id, cueId, diagnostics),
    released: resolved.released,
    held: resolved.held,
    heldSlotValues: slotValuesOf(resolved.held, ctx, cuelist.id, cueId, diagnostics),
    diagnostics,
  };
}
