import {
  BeaconError,
  COLOR_ATTRIBUTE,
  EFFECT_OVERLAP_RATES,
  GROUPING_DIRECTIONS,
  KNOWN_ATTRIBUTES,
  POSITION_SHAPES,
  WAVEFORMS,
  newId,
  timingStrictError,
} from '@beacon/core';
import type { CueRecord, CuelistRecord, EffectId, EffectInstance, Preset } from '@beacon/core';
import { z } from 'zod';
import { computeCueState, computeProgrammerPreview } from '../playback/cue-state.js';
import { parseColor } from './colors.js';
import { clusterSchema, describeEffect, effectLines, summarizeState } from './describe-state.js';
import { categoryName, findPreset, loadRig, plural, resolveTargets } from './rig.js';
import type { RigModel } from './rig.js';
import {
  colorInput,
  cuelistRef,
  defineTool,
  findCuelist,
  fromPercent,
  targetsInput,
} from './tool-kit.js';
import type { McpTool, ToolEnv } from './types.js';

interface EditResult {
  applied: number;
  skipped: string[];
  mode: 'live' | 'blind';
}

const modeOut = z.enum(['live', 'blind']);

/** Make the caller's programmer blind (the safe default for AI work) and say so. */
async function ensureBlind(env: ToolEnv): Promise<void> {
  if (env.services.programmer.mode(env.actor) !== 'blind') {
    await env.run('programmer.setMode', { mode: 'blind' });
  }
}

function skippedNote(rig: RigModel, what: string, skipped: readonly string[]): string | null {
  if (skipped.length === 0) return null;
  const numbers = rig.fixtures
    .filter((e) => skipped.includes(e.fixture.id))
    .map((e) => e.fixture.number);
  return `${what} was skipped on ${plural(numbers.length, 'fixture')} that cannot do it (${numbers.join(', ')}).`;
}

const lookOut = z.object({
  mode: modeOut,
  fixtureNumbers: z.array(z.number().int()),
  lines: z
    .array(z.string())
    .describe('The workspace look in words, one line per group of fixtures.'),
  groups: z.array(clusterSchema),
  notes: z.array(z.string()),
});

// ---- create_look ----------------------------------------------------------------------------------

const createLook = defineTool({
  name: 'create_look',
  title: 'Build a look in the blind workspace',
  description:
    'Build a lighting look from intent in YOUR BLIND WORKSPACE: nothing you do here changes what the audience sees. Choose "targets" (fixture numbers, ranges, group names or "all"), then optionally an "intensity" in percent, a "color" (name like "warm white", "congo blue", "amber"; hex; or RGB), "presets" (preset names to apply, e.g. a color preset) and a "position" preset (e.g. "Pulpit Focus"). The call replaces what was in your workspace ("clearFirst": true, the default) and returns a preview summary such as "Front wash (101-108): 70%, blue". Adjust with set_attribute / apply_preset / another create_look (set "clearFirst": false to add to the current look), then store it with record_cue.',
  requires: ['program.edit'],
  hints: { idempotent: true },
  input: z
    .object({
      targets: targetsInput,
      intensity: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe('Intensity in percent (0 = off, 100 = full).'),
      color: colorInput.optional(),
      presets: z
        .array(z.string().min(1).max(100))
        .max(20)
        .optional()
        .describe(
          'Names of presets to apply to the targets (a color or beam preset). Preset names are listed by describe_rig.',
        ),
      position: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('Name of a Position preset to apply (where moving heads point).'),
      clearFirst: z
        .boolean()
        .default(true)
        .describe(
          'Start from an empty workspace (default). Set false to add to what is already there.',
        ),
    })
    .refine(
      (v) =>
        v.intensity !== undefined ||
        v.color !== undefined ||
        (v.presets?.length ?? 0) > 0 ||
        v.position !== undefined,
      {
        message: 'give at least one of intensity, color, presets or position',
        path: ['intensity'],
      },
    ),
  output: lookOut,
  async run(input, env) {
    const { services } = env;
    const rig = loadRig(services);
    const targets = resolveTargets(rig, input.targets);
    const color = input.color === undefined ? undefined : parseColor(input.color);
    const presets = (input.presets ?? []).map((p) => findPreset(rig, p));
    const position = input.position === undefined ? undefined : findPreset(rig, input.position);
    const positionFamily = (p: Preset): boolean =>
      rig.presetCategories.find((c) => c.id === p.category)?.families.includes('Position') ??
      p.category === 'Position';
    if (position && !positionFamily(position)) {
      throw BeaconError.validation(
        `"${position.name}" is a ${categoryName(rig, position)} preset, not a Position preset. Pass it in "presets" instead.`,
        [{ path: ['position'], message: 'not a Position preset' }],
      );
    }

    const notes: string[] = [];
    await ensureBlind(env);
    if (input.clearFirst) await env.run('programmer.clear', {});
    await env.run('selection.set', { fixtureIds: targets.fixtureIds });
    if (input.intensity !== undefined) {
      const r = await env.run<EditResult>('programmer.setIntensity', {
        fixtureIds: targets.fixtureIds,
        level: fromPercent(input.intensity),
      });
      const note = skippedNote(rig, 'Intensity', r.skipped);
      if (note) notes.push(note);
    }
    if (color) {
      const r = await env.run<EditResult>('programmer.setColor', {
        fixtureIds: targets.fixtureIds,
        color: color.intent,
      });
      const note = skippedNote(rig, `Color "${color.label}"`, r.skipped);
      if (note) notes.push(note);
    }
    for (const preset of [...presets, ...(position ? [position] : [])]) {
      const r = await env.run<EditResult>('programmer.applyPreset', {
        presetId: preset.id,
        fixtureIds: targets.fixtureIds,
      });
      if (r.applied === 0) {
        notes.push(
          `Preset "${preset.name}" has no values for ${targets.label}; nothing was applied.`,
        );
      }
    }

    const preview = computeProgrammerPreview(services, env.actor, 'none');
    const summary = summarizeState(rig, preview, 'look');
    const text = [
      `Blind workspace set for ${targets.label}. Nothing changed on stage (blind).`,
      ...summary.lines.map((l) => `- ${l}`),
      ...notes,
      'Next: adjust it, or record_cue to store it as a cue (it will be marked pending review).',
    ].join('\n');
    return {
      text,
      data: {
        mode: 'blind' as const,
        fixtureNumbers: targets.entries.map((e) => e.fixture.number),
        lines: summary.lines,
        groups: summary.clusters,
        notes,
      },
    };
  },
});

// ---- create_effect --------------------------------------------------------------------------------

const ATTRIBUTE_NAME_HINT = 'an attribute name such as "intensity", "pan", "zoom"';

const createEffect = defineTool({
  name: 'create_effect',
  title: 'Add an effect to the blind workspace',
  description:
    'Add a moving effect to YOUR BLIND WORKSPACE (nothing changes on stage). "kind": "chase" steps a list of "colors" across the targets (color names such as "red", "blue", "warm white"); "waveform" modulates one attribute (default intensity) with a wave ("sine", "triangle", "square", "sawUp", "sawDown", "ramp", "random", "step") for pulses and fades; "shape" moves pan/tilt in a "circle", "figure8", "panWave", "tiltWave" or "square". Speed: "rateMultiplier" locks it to the global tempo (1 = one cycle per beat, 2 = twice as fast, 0.5 = half; the tempo is set by tempo.set / tap, default 120 BPM), or "rateHz" gives a fixed speed in cycles per second. "spreadDegrees" (0-360) offsets the targets in order so the effect travels along them: 360 spreads one full cycle over the targets (a chase across a row of lights), 0 moves them all together. "overlapPercent" (0-100) makes the targets take turns instead: 0 runs the effect on one light at a time, 100 on all at once; lights that wait stay at their normal value (an intensity wave waits at its low end), and "overlapRate" says whether one cycle of the speed is a pass over all lights ("cycle", default) or the turn of one light ("fixture"). "direction" is forward, reverse, bounce or center-out. "sizePercent" is the amplitude for waves and shapes (default 100). Optionally also set "intensity" (percent) on the targets so the effect is visible. The effect is stored with the workspace: record_cue records it in the cue (a cue can hold several effects; call create_effect again for more). Use clearFirst to drop earlier programmer values and effects.',
  requires: ['program.edit'],
  input: z
    .object({
      targets: targetsInput,
      kind: z.enum(['chase', 'waveform', 'shape']),
      name: z.string().min(1).max(200).optional().describe('A short name, e.g. "Rainbow chase".'),
      colors: z
        .array(colorInput)
        .min(2)
        .max(32)
        .optional()
        .describe('For a chase: the colors in order, e.g. ["red", "blue", "white"].'),
      waveform: z.enum(WAVEFORMS).default('sine').describe('For kind "waveform".'),
      attribute: z
        .string()
        .min(1)
        .max(60)
        .default('intensity')
        .describe(`For kind "waveform": what to modulate (${ATTRIBUTE_NAME_HINT}).`),
      shape: z.enum(POSITION_SHAPES).default('circle').describe('For kind "shape".'),
      rateMultiplier: z
        .number()
        .positive()
        .max(64)
        .optional()
        .describe('Tempo-locked speed: cycles per beat (1, 2, 0.5, 4...). Default 1.'),
      rateHz: z
        .number()
        .positive()
        .max(100)
        .optional()
        .describe('Fixed speed in cycles per second, instead of rateMultiplier.'),
      spreadDegrees: z
        .number()
        .min(0)
        .max(360)
        .default(0)
        .describe('0-360: how far apart in the cycle the first and last target are.'),
      overlapPercent: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe('The targets take turns, overlapping this much. Replaces spreadDegrees.'),
      overlapRate: z
        .enum(EFFECT_OVERLAP_RATES)
        .default('cycle')
        .describe('With overlapPercent: what one cycle of the speed is.'),
      direction: z.enum(GROUPING_DIRECTIONS).default('forward'),
      sizePercent: z.number().min(0).max(100).default(100),
      intensity: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe('Also set this intensity (percent) on the targets.'),
      clearFirst: z
        .boolean()
        .default(false)
        .describe('Start from an empty workspace (values and effects). Default: add to it.'),
    })
    .superRefine((v, ctx) => {
      if (v.kind === 'chase' && !v.colors) {
        ctx.addIssue({
          code: 'custom',
          path: ['colors'],
          message: 'a chase needs "colors" (at least two)',
        });
      }
      if (v.rateMultiplier !== undefined && v.rateHz !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['rateHz'],
          message: 'give rateMultiplier or rateHz, not both',
        });
      }
    }),
  output: z.object({
    mode: modeOut,
    effectId: z.string(),
    fixtureNumbers: z.array(z.number().int()),
    description: z.string().describe('The effect in words.'),
    notes: z.array(z.string()),
  }),
  async run(input, env) {
    const { services } = env;
    const rig = loadRig(services);
    const targets = resolveTargets(rig, input.targets);
    const colors = input.colors?.map(parseColor);
    const notes: string[] = [];
    await ensureBlind(env);
    if (input.clearFirst) await env.run('programmer.clear', {});
    await env.run('selection.set', { fixtureIds: targets.fixtureIds });
    if (input.intensity !== undefined) {
      const r = await env.run<EditResult>('programmer.setIntensity', {
        fixtureIds: targets.fixtureIds,
        level: fromPercent(input.intensity),
      });
      const note = skippedNote(rig, 'Intensity', r.skipped);
      if (note) notes.push(note);
    }

    const defaultName =
      input.kind === 'chase'
        ? `${(colors ?? []).map((c) => c.label).join('-')} chase`
        : input.kind === 'shape'
          ? `${input.shape} movement`
          : `${input.waveform} ${input.attribute}`;
    const attribute = input.kind === 'waveform' ? resolveAttribute(input.attribute) : undefined;
    const effect = {
      id: newId<EffectId>(),
      name: (input.name ?? defaultName).slice(0, 200),
      targets: { fixtureIds: targets.fixtureIds },
      kind:
        input.kind === 'chase'
          ? 'color-chase'
          : input.kind === 'shape'
            ? 'position-shape'
            : 'waveform',
      attributes:
        input.kind === 'waveform' ? [attribute] : input.kind === 'chase' ? 'Color' : 'Position',
      ...(input.kind === 'waveform' ? { waveform: input.waveform } : {}),
      ...(input.kind === 'shape' ? { shape: input.shape } : {}),
      ...(colors ? { colors: colors.map((c) => c.intent) } : {}),
      rate:
        input.rateHz !== undefined
          ? { mode: 'hz', hz: input.rateHz }
          : { mode: 'tempo', multiplier: input.rateMultiplier ?? 1 },
      size: input.kind === 'chase' ? 1 : input.sizePercent / 100,
      // Solid chase colors (without a duty a chase goes dark for half of every step).
      ...(input.kind === 'chase' ? { duty: 1 } : {}),
      // Solid chase colors (without a duty a chase goes dark for half of every step).
      ...(input.kind === 'chase' ? { duty: 1 } : {}),
      offset: 0,
      // A wave is an absolute pulse (0..size); a shape moves around the current pan/tilt.
      mode: input.kind === 'waveform' ? 'absolute' : 'relative',
      phase: { start: 0, spreadDeg: input.spreadDegrees },
      ...(input.overlapPercent !== undefined
        ? { overlap: { amount: input.overlapPercent / 100, per: input.overlapRate } }
        : {}),
      grouping: { blocks: 1, wings: 1, direction: input.direction },
    };
    const stored = await env.run<{ effect: EffectInstance; mode: 'live' | 'blind' }>(
      'programmer.setEffect',
      { effect },
    );
    const bpm = services.playback.tempo().bpm;
    const description = describeEffect(rig, stored.effect, bpm);
    const text = [
      `Added effect ${description} to your blind workspace for ${targets.label}. Nothing changed on stage (blind).`,
      ...notes,
      'Next: record_cue to store it in a cue (it will be marked pending review), or add more with create_look / create_effect.',
    ].join('\n');
    return {
      text,
      data: {
        mode: stored.mode,
        effectId: stored.effect.id,
        fixtureNumbers: targets.entries.map((e) => e.fixture.number),
        description,
        notes,
      },
    };
  },
});

// ---- record_cue -----------------------------------------------------------------------------------

const recordCue = defineTool({
  name: 'record_cue',
  title: 'Record the blind workspace as a cue',
  description:
    'Store what is in your workspace (see create_look and create_effect: its values and effects) as a cue in a cuelist, then return how the cue looks. The cue is marked PENDING REVIEW: it plays like any cue, but a person must approve it in Beacon (you cannot approve your own work; they can also reject it, which restores the cue as it was). "cuelist" is a number, name or id; with "createCuelist": true a missing cuelist is created. Without "cueNumber" the next whole number is used. "mode": "blocked" (default) records a complete look (the current look of that cuelist plus your workspace); "tracking" records only your workspace and inherits the rest from the cue before. If the cue number already exists its values are replaced ("ifExists": "replace", default) or merged ("merge"). Timing: "fadeSec" is optional (default 2 s): ONE fade time for every parameter, rising and falling intensity and all color/position/beam changes together, no delays. The old "fadeInSec", "fadeOutSec" and "delayInSec" no longer exist and are rejected.',
  requires: ['program.edit'],
  input: z.strictObject(
    {
      cuelist: cuelistRef,
      cueNumber: z
        .string()
        .min(1)
        .max(10)
        .optional()
        .describe(
          'Cue number such as "5" or "5.5" (up to two decimals). Default: the next whole number.',
        ),
      name: z
        .string()
        .max(200)
        .optional()
        .describe('A short name for the cue, e.g. "Worship opener".'),
      mode: z.enum(['blocked', 'tracking']).default('blocked'),
      ifExists: z.enum(['replace', 'merge']).default('replace'),
      createCuelist: z
        .boolean()
        .default(false)
        .describe(
          'Create the cuelist when it does not exist (named after "cuelist" unless it is a number).',
        ),
      fadeSec: z
        .number()
        .min(0)
        .max(3600)
        .optional()
        .describe(
          'Fade time in seconds for the whole cue (every parameter fades together, no delays). Default 2.',
        ),
      keepProgrammer: z
        .boolean()
        .default(false)
        .describe(
          'Keep the workspace after recording so you can record more cues from it. Default: it is cleared.',
        ),
    },
    { error: timingStrictError },
  ),
  output: z.object({
    cuelist: z.object({
      id: z.string(),
      number: z.number().int(),
      name: z.string(),
      created: z.boolean(),
    }),
    cue: z.object({
      id: z.string(),
      number: z.string(),
      name: z.string(),
      mode: z.enum(['blocked', 'tracking']),
      created: z.boolean(),
    }),
    pendingReview: z.boolean(),
    lines: z.array(z.string()),
    groups: z.array(clusterSchema),
  }),
  async run(input, env) {
    const { services } = env;
    let list: CuelistRecord;
    let listCreated = false;
    try {
      list = findCuelist(env, input.cuelist);
    } catch (error) {
      if (!input.createCuelist || !BeaconError.is(error) || error.code !== 'NOT_FOUND') throw error;
      const numeric = /^\d+$/.test(input.cuelist.trim());
      list = await env.run<CuelistRecord>('cuelist.create', {
        name: numeric ? `Cuelist ${input.cuelist.trim()}` : input.cuelist.trim(),
        ...(numeric ? { number: Number(input.cuelist.trim()) } : {}),
      });
      listCreated = true;
    }

    const recorded = await env.run<{ cue: CueRecord; created: boolean }>('cue.record', {
      cuelistId: list.id,
      ...(input.cueNumber !== undefined ? { cueNumber: input.cueNumber } : {}),
      mode: input.ifExists,
      recordMode: input.mode,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.keepProgrammer ? { clearProgrammer: false } : {}),
    });
    let cue = recorded.cue;

    if (input.fadeSec !== undefined) {
      cue = await env.run<CueRecord>('cue.setTiming', {
        cueId: cue.id,
        timing: { fadeSec: input.fadeSec },
      });
    }

    const rig = loadRig(services);
    const state = computeCueState(services, list.id, cue.id, 'none');
    const summary = summarizeState(rig, state, 'look');
    const pending = cue.review?.status === 'pending';
    const text = [
      `Recorded cue ${cue.number}${cue.name ? ` "${cue.name}"` : ''} (${cue.mode}) in cuelist ${list.number} "${list.name}"${listCreated ? ' (new cuelist)' : ''}${recorded.created ? '' : ', replacing/merging an existing cue'}.`,
      pending
        ? 'It is PENDING REVIEW: it plays normally, but a person has to approve it in Beacon. You cannot approve it yourself.'
        : 'It is not marked for review.',
      'The cue looks like this:',
      ...summary.lines.map((l) => `- ${l}`),
      ...effectLines(rig, state.effects, services.playback.tempo().bpm),
    ].join('\n');
    return {
      text,
      data: {
        cuelist: { id: list.id, number: list.number, name: list.name, created: listCreated },
        cue: {
          id: cue.id,
          number: cue.number,
          name: cue.name,
          mode: cue.mode,
          created: recorded.created,
        },
        pendingReview: pending,
        lines: summary.lines,
        groups: summary.clusters,
      },
    };
  },
});

// ---- apply_preset / set_attribute / select ------------------------------------------------------

const programmerOut = z.object({
  mode: modeOut,
  applied: z.number().int(),
  skippedFixtures: z.array(z.number().int()),
  message: z.string(),
});

function liveWarning(mode: 'live' | 'blind'): string {
  return mode === 'live'
    ? ' WARNING: your workspace is LIVE, so this change is visible on stage right now.'
    : ' (blind: nothing changed on stage)';
}

const applyPreset = defineTool({
  name: 'apply_preset',
  title: 'Apply a preset to the workspace',
  description:
    'Apply a preset (e.g. a color or position preset such as "Warm Blue" or "Pulpit Focus") to fixtures in your workspace, by reference: if you record it, the cue keeps the link to the preset, so editing the preset later updates the cue. "targets" defaults to your current selection. Preset names are listed by describe_rig.',
  requires: ['program.edit'],
  hints: { idempotent: true },
  input: z.object({
    preset: z
      .string()
      .min(1)
      .max(100)
      .describe('Preset name, or "Category number" such as "Color 3".'),
    targets: targetsInput.optional(),
  }),
  output: programmerOut,
  async run(input, env) {
    const rig = loadRig(env.services);
    const preset = findPreset(rig, input.preset);
    const targets = input.targets ? resolveTargets(rig, input.targets) : undefined;
    const r = await env.run<EditResult>('programmer.applyPreset', {
      presetId: preset.id,
      ...(targets ? { fixtureIds: targets.fixtureIds } : {}),
    });
    const skipped = rig.fixtures
      .filter((e) => r.skipped.includes(e.fixture.id))
      .map((e) => e.fixture.number);
    const message = `Applied preset "${preset.name}" to ${plural(r.applied, 'fixture')}.${liveWarning(r.mode)}`;
    return {
      text: message,
      data: { mode: r.mode, applied: r.applied, skippedFixtures: skipped, message },
    };
  },
});

const ATTRIBUTE_ALIASES: Readonly<Record<string, string>> = {
  intensity: 'Dimmer',
  brightness: 'Dimmer',
  dimmer: 'Dimmer',
  pan: 'Pan',
  tilt: 'Tilt',
  zoom: 'Zoom',
  iris: 'Iris',
  focus: 'Focus1',
  frost: 'Frost1',
  gobo: 'Gobo1',
  strobe: 'Shutter1Strobe',
  shutter: 'Shutter1',
  prism: 'Prism1',
};

/** "intensity" -> Dimmer, "zoom" -> Zoom, exact GDTF names pass through case-insensitively. */
function resolveAttribute(name: string): string {
  const t = name.trim();
  const lower = t.toLowerCase();
  const alias = ATTRIBUTE_ALIASES[lower];
  if (alias) return alias;
  const known = (KNOWN_ATTRIBUTES as readonly string[]).find((a) => a.toLowerCase() === lower);
  return known ?? t;
}

const setAttribute = defineTool({
  name: 'set_attribute',
  title: 'Set one attribute in the workspace',
  description:
    'Set one attribute on fixtures in your workspace. "attribute" is a name such as "intensity", "pan", "tilt", "zoom", "focus", "iris", "frost", "gobo", "strobe", or an exact attribute key (e.g. "ColorAdd_R", "Gobo1", "Pan.3" for cell 3). Give exactly one of: "percent" (0-100), "delta" (relative change in percent points, e.g. -10), "capability" (a named range such as a gobo or "Open") or "color". "targets" defaults to your current selection. In your blind workspace this only stages the change.',
  requires: ['program.edit'],
  input: z
    .object({
      attribute: z.string().min(1).max(60),
      percent: z.number().min(0).max(100).optional(),
      delta: z.number().min(-100).max(100).optional(),
      capability: z.string().min(1).max(100).optional(),
      color: colorInput.optional(),
      targets: targetsInput.optional(),
    })
    .refine(
      (v) =>
        [v.percent, v.delta, v.capability, v.color].filter((x) => x !== undefined).length === 1,
      { message: 'give exactly one of percent, delta, capability or color', path: ['percent'] },
    ),
  output: programmerOut,
  async run(input, env) {
    const rig = loadRig(env.services);
    const targets = input.targets ? resolveTargets(rig, input.targets) : undefined;
    const fixtureIds = targets ? { fixtureIds: targets.fixtureIds } : {};
    let r: EditResult;
    let what: string;
    if (input.color !== undefined) {
      const color = parseColor(input.color);
      r = await env.run<EditResult>('programmer.setColor', { ...fixtureIds, color: color.intent });
      what = `color "${color.label}"`;
    } else {
      const attribute = resolveAttribute(input.attribute);
      const value =
        input.percent !== undefined
          ? { kind: 'raw', value: fromPercent(input.percent) }
          : input.delta !== undefined
            ? { kind: 'relative', delta: Math.max(-1, Math.min(1, input.delta / 100)) }
            : { kind: 'capability', id: input.capability };
      r = await env.run<EditResult>('programmer.setAttribute', { ...fixtureIds, attribute, value });
      what = `${attribute}${input.percent !== undefined ? ` ${input.percent}%` : input.delta !== undefined ? ` ${input.delta >= 0 ? '+' : ''}${input.delta}%` : ` ${input.capability}`}`;
      if (attribute === COLOR_ATTRIBUTE) what = 'color';
    }
    const skipped = rig.fixtures
      .filter((e) => r.skipped.includes(e.fixture.id))
      .map((e) => e.fixture.number);
    const message = `Set ${what} on ${plural(r.applied, 'fixture')}${skipped.length > 0 ? `; skipped ${skipped.join(', ')} (no such attribute)` : ''}.${liveWarning(r.mode)}`;
    return {
      text: message,
      data: { mode: r.mode, applied: r.applied, skippedFixtures: skipped, message },
    };
  },
});

const select = defineTool({
  name: 'select',
  title: 'Select fixtures',
  description:
    'Choose which fixtures later workspace tools (set_attribute, apply_preset) act on when you do not pass "targets". "action": "set" (default) replaces the selection, "add" appends, "clear" empties it. Selecting never changes the stage output.',
  requires: ['program.edit'],
  hints: { idempotent: true },
  input: z.object({
    targets: targetsInput.optional(),
    action: z.enum(['set', 'add', 'clear']).default('set'),
  }),
  output: z.object({ selectedFixtures: z.array(z.number().int()), message: z.string() }),
  async run(input, env) {
    const rig = loadRig(env.services);
    let selection: string[];
    if (input.action === 'clear') {
      selection = (await env.run<{ selection: string[] }>('selection.clear', {})).selection;
    } else {
      if (!input.targets) {
        throw BeaconError.validation('"targets" is required to set or add to the selection', [
          { path: ['targets'], message: 'required' },
        ]);
      }
      const targets = resolveTargets(rig, input.targets);
      selection = (
        await env.run<{ selection: string[] }>(
          input.action === 'add' ? 'selection.add' : 'selection.set',
          { fixtureIds: targets.fixtureIds },
        )
      ).selection;
    }
    const numberOf = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e.fixture.number]));
    const numbers = selection
      .map((id) => numberOf.get(id))
      .filter((n): n is number => n !== undefined);
    const message =
      numbers.length === 0
        ? 'Selection is empty.'
        : `Selected ${plural(numbers.length, 'fixture')}: ${numbers.join(', ')}.`;
    return { text: message, data: { selectedFixtures: numbers, message } };
  },
});

// ---- undo -----------------------------------------------------------------------------------------

const undoTool = defineTool({
  name: 'undo',
  title: 'Undo your last change',
  description:
    "Undo the most recent undoable change made with THIS token (cue recordings, edits, preset changes). It only reverses your own changes, never another user's. Playback (go, back, jump) cannot be undone.",
  requires: ['show.view'],
  input: z.object({ steps: z.number().int().min(1).max(50).default(1) }),
  output: z.object({
    applied: z.number().int(),
    undone: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
  async run(input, env) {
    const r = await env.run<{
      applied: number;
      entries: { summary: string }[];
      warnings: string[];
    }>('undo', { steps: input.steps });
    const undone = r.entries.map((e) => e.summary);
    const text =
      r.applied === 0
        ? 'Nothing to undo: there are no earlier changes from this token.'
        : `Undid ${plural(r.applied, 'change')}: ${undone.join('; ')}.${r.warnings.length > 0 ? ` Warnings: ${r.warnings.join('; ')}` : ''}`;
    return { text, data: { applied: r.applied, undone, warnings: r.warnings } };
  },
});

export const writeTools: McpTool[] = [
  createLook,
  createEffect,
  recordCue,
  applyPreset,
  setAttribute,
  select,
  undoTool,
];
