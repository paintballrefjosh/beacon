import { compareCueNumbers } from '../schemas/index.js';
import type {
  AttributeValues,
  Cue,
  Cuelist,
  CuelistTimecode,
  Fixture,
  FixtureProfile,
  FixtureValues,
  Group,
  Preset,
} from '../schemas/index.js';
import type { Diagnostic } from './diagnostics.js';
import { EffectCompileCache, expandPresetEffects, presetIdsOf } from './fx-compile.js';
import { resolveCuelistEffects, resolveCuelistValues } from './resolve.js';
import type {
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramEffect,
  ProgramSettings,
  ProgramTiming,
  ProgramTrigger,
  SlotValues,
} from './types.js';
import { checkTimecode, parseTimecodeFrames } from './timecode.js';
import { createProgramContext, resolveFixtureInto } from './values.js';
import type { ProgramContext, ValueSink } from './values.js';

/** Input of {@link compileProgram}: the whole show, already loaded. */
export interface CompileInput {
  /** Monotonic program version, echoed in playback state. */
  version: number;
  fixtures: readonly Fixture[];
  profiles: readonly FixtureProfile[];
  groups: readonly Group[];
  presets: readonly Preset[];
  /** Cues should be sorted by `compareCueNumbers`; an unsorted list is sorted on a copy. */
  cuelists: readonly Cuelist[];
  settings: ProgramSettings;
}

/** A cue that fires from timecode (see {@link ProgramTimecodeCuelist}). */
export interface ProgramTimecodeCue {
  cueId: string;
  cueNumber: string;
  /** The cue's `trigger.frame` label as written. */
  frame: string;
}

/**
 * A cuelist with timecode enabled and its timecode-triggered cues, in cue order. Not part of
 * the engine's program (the engine never fires these): the server's timecode service drives
 * them with `cuelist.jump`. Cues whose frame is invalid for the cuelist's rate are left out
 * (a diagnostic says so).
 */
export interface ProgramTimecodeCuelist {
  cuelistId: string;
  cuelistNumber: number;
  name: string;
  timecode: CuelistTimecode;
  cues: ProgramTimecodeCue[];
}

export interface CompileResult {
  program: PlaybackProgram;
  diagnostics: Diagnostic[];
  /** Cuelists with timecode enabled (see {@link ProgramTimecodeCuelist}). */
  timecode: ProgramTimecodeCuelist[];
}

/**
 * A reusable scratch buffer: values are written by slot index and the touched indexes
 * collected, so a cue can be emitted as sorted typed arrays without per-entry allocation.
 */
class ScratchSink implements ValueSink {
  private readonly values: Float32Array;
  private readonly seen: Uint8Array;
  private touched: number[] = [];

  constructor(size: number) {
    this.values = new Float32Array(size);
    this.seen = new Uint8Array(size);
  }

  set(slot: number, value: number): void {
    if (this.seen[slot] === 0) {
      this.seen[slot] = 1;
      this.touched.push(slot);
    }
    this.values[slot] = value;
  }

  /** Emit sorted slots/values and reset. */
  drain(): SlotValues {
    const slots = Int32Array.from(this.touched).sort();
    const values = new Float32Array(slots.length);
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i] as number;
      values[i] = this.values[s] as number;
      this.seen[s] = 0;
    }
    this.touched = [];
    return { slots, values };
  }
}

/** Collects diagnostics, dropping exact duplicates (same message and ref). */
function makeCollector(): { diagnostics: Diagnostic[]; report: (d: Diagnostic) => void } {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  return {
    diagnostics,
    report(d) {
      const r = d.ref;
      const key = `${d.level}|${d.message}|${r?.cuelistId ?? ''}|${r?.cueId ?? ''}|${r?.fixtureId ?? ''}|${r?.presetId ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      diagnostics.push(d);
    },
  };
}

function compileTiming(timing: Cue['timing']): ProgramTiming {
  const byCategory: ProgramTiming['byCategory'] = {};
  for (const [cat, v] of Object.entries(timing.byCategory ?? {})) {
    byCategory[cat as keyof ProgramTiming['byCategory']] = {
      fadeSec: v.fadeSec,
      delaySec: v.delaySec,
    };
  }
  return {
    fadeInSec: timing.fadeInSec,
    delayInSec: timing.delayInSec,
    fadeOutSec: timing.fadeOutSec,
    delayOutSec: timing.delayOutSec,
    byCategory,
    curve: timing.curve ?? 'linear',
  };
}

/**
 * Compile a whole show into a {@link PlaybackProgram}: build the slot layout, resolve every
 * cue's tracking/blocked state, expand presets and colour intents, and emit each cue as sorted
 * `Int32Array` slots + `Float32Array` values.
 *
 * Notes:
 * - Cue values are the full resolved look. `unrecordedFixtures: 'hold'` is applied by the
 *   engine at runtime (slots the cuelist touched before but this cue does not set); the
 *   compiler only records the flag.
 * - **Effects** (SPEC §6): `ProgramCue.effects` are the effects running while the cue is active.
 *   They follow the value rules: a blocked cue has exactly its own effects, a tracking cue
 *   inherits the previous cue's effects (minus its `stopEffects`) and adds/overrides by effect
 *   id. Effects of FX presets referenced by the cue's
 *   (resolved) values come first, with id `presetId:effectId`, then the cue's own. See
 *   `compileEffect` for how an effect becomes slots and phases. Effects that track unchanged
 *   compile once and share the same `ProgramEffect` object across cues.
 * - `trigger: timecode` is compiled as `go` (it stays manually GO-able; the engine never fires
 *   it): when the cuelist has timecode enabled the cue goes into `CompileResult.timecode` for
 *   the server's timecode service (invalid frames and cues sharing a frame are diagnosed),
 *   otherwise it gets a warning that nothing will fire it. A `link` to a cue that is not in
 *   the same cuelist compiles to `null` with a warning.
 * - Never throws on bad data; problems become diagnostics (duplicates are collapsed).
 */
export function compileProgram(input: CompileInput): CompileResult {
  const { diagnostics, report } = makeCollector();
  const { ctx, diagnostics: layoutDiagnostics } = createProgramContext(input);
  layoutDiagnostics.forEach(report);
  const sink = new ScratchSink(ctx.slots.length);
  const fxCache = new EffectCompileCache();

  const timecode: ProgramTimecodeCuelist[] = [];
  const cuelists: ProgramCuelist[] = input.cuelists.map((cuelist) => {
    const cues = isSorted(cuelist.cues)
      ? cuelist.cues
      : [...cuelist.cues].sort((a, b) => compareCueNumbers(a.number, b.number));
    const looks = resolveCuelistValues({ ...cuelist, cues });
    const fxLooks = resolveCuelistEffects({ ...cuelist, cues });
    const indexById = new Map(cues.map((c, i) => [c.id as string, i]));

    const tc = cuelist.timecode;
    const tcCues: ProgramTimecodeCue[] = [];
    const tcFrames = new Map<number, string>();
    const programCues: ProgramCue[] = cues.map((cue, i) => {
      const ref = { cuelistId: cuelist.id, cueId: cue.id };
      const look = looks[i] ?? {};
      for (const fixtureId in look) {
        resolveFixtureInto(sink, fixtureId, look[fixtureId] as AttributeValues, ctx, report, ref);
      }
      const { slots, values } = sink.drain();

      // Effects: FX presets referenced by the look, then the cue's own/tracked effects.
      const effects: ProgramEffect[] = [];
      const presetRefs = new Map<string, true>();
      for (const fixtureId in look) {
        for (const id of presetIdsOf(look[fixtureId] as AttributeValues)) presetRefs.set(id, true);
      }
      for (const p of expandPresetEffects(presetRefs, ctx)) {
        const compiled = fxCache.compile(p.original, p.presetId, ctx, report, ref);
        if (compiled) effects.push(compiled);
      }
      for (const fx of fxLooks[i] ?? []) {
        const compiled = fxCache.compile(fx, null, ctx, report, ref);
        if (compiled) effects.push(compiled);
      }

      let trigger: ProgramTrigger;
      if (cue.trigger.kind === 'timecode') {
        if (!tc?.enabled) {
          report({
            level: 'warning',
            message: `Cue ${cue.number}: timecode trigger, but timecode is off for this cuelist; it only runs on a manual GO`,
            ref,
          });
        } else {
          const label = cue.trigger.frame;
          const problem = checkTimecode(label, tc.rate).message;
          if (problem) {
            report({
              level: 'warning',
              message: `Cue ${cue.number}: invalid timecode "${label}" (${problem}); it will not fire from timecode`,
              ref,
            });
          } else {
            const rate = tc.rate ?? (label.includes(';') ? 29.97 : 30);
            const frames = parseTimecodeFrames(label, rate) as number;
            const clash = tcFrames.get(frames);
            if (clash !== undefined) {
              report({
                level: 'warning',
                message: `Cue ${cue.number} shares timecode ${label} with cue ${clash}; only the later cue fires`,
                ref,
              });
            }
            tcFrames.set(frames, cue.number);
            tcCues.push({ cueId: cue.id, cueNumber: cue.number, frame: label });
          }
        }
        trigger = { kind: 'go' };
      } else if (cue.trigger.kind === 'go') {
        trigger = { kind: 'go' };
      } else {
        trigger = { kind: cue.trigger.kind, waitSec: cue.trigger.waitSec };
      }

      let link: ProgramCue['link'] = null;
      if (cue.link) {
        const target = indexById.get(cue.link.cueId);
        if (target === undefined) {
          report({
            level: 'warning',
            message: `Cue ${cue.number}: link target ${cue.link.cueId} is not in this cuelist`,
            ref,
          });
        } else {
          link = { cueIndex: target, loopCount: cue.link.loopCount ?? null };
        }
      }

      return {
        id: cue.id,
        number: cue.number,
        name: cue.name,
        slots,
        values,
        timing: compileTiming(cue.timing),
        trigger,
        link,
        markEnabled: cue.markEnabled,
        effects,
      };
    });

    if (tc?.enabled) {
      timecode.push({
        cuelistId: cuelist.id,
        cuelistNumber: cuelist.number,
        name: cuelist.name,
        timecode: tc,
        cues: tcCues,
      });
    }

    return {
      id: cuelist.id,
      number: cuelist.number,
      name: cuelist.name,
      priority: cuelist.priority,
      intensityMerge: cuelist.intensityMerge,
      unrecordedFixtures: cuelist.unrecordedFixtures,
      releaseTimeSec: cuelist.releaseTimeSec,
      wrap: cuelist.wrap,
      masterLevel: cuelist.masterLevel,
      cues: programCues,
    };
  });

  return {
    program: { version: input.version, slots: ctx.slots, cuelists, settings: input.settings },
    diagnostics,
    timecode,
  };
}

function isSorted(cues: readonly Cue[]): boolean {
  for (let i = 1; i < cues.length; i++) {
    if (compareCueNumbers((cues[i - 1] as Cue).number, (cues[i] as Cue).number) > 0) return false;
  }
  return true;
}

/**
 * Compile fixture values (programmer, parked values) into sorted sparse slot values, using
 * the same resolution as cues (presets, colour, capabilities). Diagnostics are appended to
 * `diagnostics` when given.
 */
export function compileSlotValues(
  values: FixtureValues,
  ctx: ProgramContext,
  diagnostics?: Diagnostic[],
): SlotValues {
  const sink = new ScratchSink(ctx.slots.length);
  const { report, diagnostics: collected } = makeCollector();
  for (const fixtureId in values) {
    const own = values[fixtureId as keyof typeof values];
    if (own) resolveFixtureInto(sink, fixtureId, own, ctx, report);
  }
  diagnostics?.push(...collected);
  return sink.drain();
}
