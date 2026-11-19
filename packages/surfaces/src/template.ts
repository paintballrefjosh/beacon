import { z } from 'zod';
import {
  bindingBehaviorSchema,
  bindingDraftSchema,
  bindingInputSchema,
  bindingOptionsSchema,
  feedbackKindSchema,
  feedbackLevelSchema,
  feedbackSourceSchema,
  jsonValueSchema,
  midiChannelSchema,
  midiNumberSchema,
} from '@beacon/core';
import type { BindingDraft, FeedbackLevel, FeedbackSourceKind, SurfaceId } from '@beacon/core';

/**
 * Hardware templates: what a device's controls are called and send (`controls`), how its LEDs
 * are driven (`feedback.styles`) and ready-made mappings (`presets`) that
 * `binding.applyTemplate` expands into bindings.
 *
 * Templates are JSON files (`templates/*.json`), validated by {@link surfaceTemplateSchema}.
 * Community-contributed templates only need this shape.
 *
 * ## Preset expansion
 *
 * A preset binding entry may have `repeat: [{ var: 'c', from?: 1, count: 8 }, ...]` (the
 * cartesian product of the listed variables) and strings containing `{expr}` placeholders.
 * `expr` is a sum of variables and integers (`{c}`, `{c-1+firstCuelist}`, `{9-r}`). A value
 * that is exactly one placeholder becomes a number; `{s:expr}` makes it a string (cue numbers are
 * strings). Preset `options` declare extra numeric variables with defaults (for example
 * `firstCuelist`), which `binding.applyTemplate` can override.
 */

export const CONTROL_TYPES = ['pad', 'button', 'fader', 'knob', 'encoder'] as const;

const templateLedSchema = z.object({
  kind: feedbackKindSchema.exclude(['osc']),
  channel: midiChannelSchema.optional(),
  number: midiNumberSchema.optional(),
});
export type TemplateLed = z.infer<typeof templateLedSchema>;

export const templateControlSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(CONTROL_TYPES),
  /** What the control sends. */
  input: bindingInputSchema,
  /** Where its LED / motor is driven, if it has one (default: same channel and number). */
  led: templateLedSchema.optional(),
});
export type TemplateControl = z.infer<typeof templateControlSchema>;

export const feedbackStyleSchema = z.object({ on: feedbackLevelSchema, off: feedbackLevelSchema });
export type FeedbackStyle = z.infer<typeof feedbackStyleSchema>;

const repeatSchema = z.object({
  var: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  from: z.number().int().default(1),
  count: z.number().int().min(1).max(128),
});

const presetEntrySchema = z.object({
  repeat: z.array(repeatSchema).optional(),
  /** Control id (may contain placeholders). */
  control: z.string().min(1),
  command: z.string().min(1),
  args: z.record(z.string(), jsonValueSchema).default({}),
  behavior: bindingBehaviorSchema,
  options: bindingOptionsSchema.optional(),
  feedback: z
    .object({
      /** A feedback source; numbers may be placeholder strings. */
      source: z.record(z.string(), jsonValueSchema),
      on: feedbackLevelSchema.optional(),
      off: feedbackLevelSchema.optional(),
    })
    .optional(),
});
export type PresetEntry = z.infer<typeof presetEntrySchema>;

export const templatePresetSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  description: z.string().default(''),
  options: z
    .record(z.string(), z.object({ default: z.number(), description: z.string().optional() }))
    .default({}),
  bindings: z.array(presetEntrySchema).min(1),
});
export type TemplatePreset = z.infer<typeof templatePresetSchema>;

export const surfaceTemplateSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  manufacturer: z.string().min(1),
  description: z.string().default(''),
  /** Substrings of MIDI port names (case-insensitive) that identify the device. */
  portMatch: z.array(z.string().min(1)).default([]),
  /**
   * `false` until someone has tested the template on real hardware. All built-in templates
   * were written from public protocol documents and are unverified; see `notes`.
   */
  verified: z.boolean().default(false),
  /** Setup instructions and known uncertainties. */
  notes: z.array(z.string()).default([]),
  controls: z.array(templateControlSchema).min(1),
  feedback: z
    .object({
      /** Named colours (name to velocity) for UI pickers. */
      palette: z.record(z.string(), z.number().int().min(0).max(127)).default({}),
      /** Default look per source kind; `default` is the fallback. */
      styles: z.record(z.string(), feedbackStyleSchema).default({}),
    })
    .default({ palette: {}, styles: {} }),
  presets: z.array(templatePresetSchema).min(1),
});
export type SurfaceTemplate = z.infer<typeof surfaceTemplateSchema>;

/** Used when a template has no style for a source kind. */
export const DEFAULT_FEEDBACK_STYLE: FeedbackStyle = {
  on: { value: 127 },
  off: { value: 0 },
};

/** The on/off look for a source kind on a surface made from `template`. */
export function feedbackStyleFor(
  template: SurfaceTemplate | undefined,
  source: FeedbackSourceKind,
): FeedbackStyle {
  const styles = template?.feedback.styles;
  return styles?.[source] ?? styles?.['default'] ?? DEFAULT_FEEDBACK_STYLE;
}

// ---- expansion --------------------------------------------------------------------------

type Vars = Readonly<Record<string, number>>;

function evalExpr(expr: string, vars: Vars): number {
  const text = expr.replace(/\s+/g, '');
  const tokens = text.match(/[A-Za-z_][A-Za-z0-9_]*|\d+|[+-]/g);
  if (!tokens || tokens.join('') !== text)
    throw new Error(`bad placeholder expression "{${expr}}"`);
  let total = 0;
  let sign = 1;
  let expectTerm = true;
  for (const token of tokens) {
    if (token === '+' || token === '-') {
      if (expectTerm && token === '-') {
        sign = -sign;
        continue;
      }
      if (expectTerm) throw new Error(`bad placeholder expression "{${expr}}"`);
      sign = token === '-' ? -1 : 1;
      expectTerm = true;
      continue;
    }
    if (!expectTerm) throw new Error(`bad placeholder expression "{${expr}}"`);
    const value = /^\d/.test(token) ? Number(token) : vars[token];
    if (value === undefined) throw new Error(`unknown variable "${token}" in "{${expr}}"`);
    total += sign * value;
    sign = 1;
    expectTerm = false;
  }
  if (expectTerm) throw new Error(`bad placeholder expression "{${expr}}"`);
  return total;
}

function substituteString(text: string, vars: Vars): string | number {
  const whole = /^\{(s:)?([^{}]+)\}$/.exec(text);
  if (whole) {
    const n = evalExpr(whole[2] as string, vars);
    return whole[1] ? String(n) : n;
  }
  return text.replace(/\{(?:s:)?([^{}]+)\}/g, (_m, expr: string) => String(evalExpr(expr, vars)));
}

function substitute(value: unknown, vars: Vars): unknown {
  if (typeof value === 'string') return substituteString(value, vars);
  if (Array.isArray(value)) return value.map((v: unknown) => substitute(v, vars));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
  }
  return value;
}

function* combinations(repeat: PresetEntry['repeat']): Generator<Vars> {
  if (!repeat || repeat.length === 0) {
    yield {};
    return;
  }
  const [first, ...rest] = repeat;
  if (!first) return;
  for (let i = 0; i < first.count; i++) {
    const n = first.from + i;
    for (const tail of combinations(rest)) {
      yield { ...tail, [first.var]: n, [`${first.var}0`]: i };
    }
  }
}

function feedbackKindOf(led: TemplateLed | undefined, input: TemplateControl['input']) {
  if (led) return led.kind;
  return input.kind === 'midi-cc'
    ? 'midi-cc'
    : input.kind === 'midi-pitchbend'
      ? 'midi-pitchbend'
      : 'midi-note';
}

export interface ExpandOptions {
  /** Preset to expand; default the template's first. */
  presetId?: string | undefined;
  /** Overrides for the preset's declared numeric options. */
  options?: Readonly<Record<string, number>> | undefined;
  surfaceId: SurfaceId;
}

/**
 * Expand one preset of `template` into binding drafts for `surfaceId`. Throws with a message
 * naming the entry if the preset is malformed (unknown control, missing LED, invalid binding).
 */
export function expandTemplatePreset(
  template: SurfaceTemplate,
  { presetId, options, surfaceId }: ExpandOptions,
): BindingDraft[] {
  const preset = presetId ? template.presets.find((p) => p.id === presetId) : template.presets[0];
  if (!preset) throw new Error(`template "${template.id}" has no preset "${presetId ?? ''}"`);
  const baseVars: Record<string, number> = {};
  for (const [name, spec] of Object.entries(preset.options)) {
    baseVars[name] = options?.[name] ?? spec.default;
  }
  const controls = new Map(template.controls.map((c) => [c.id, c]));
  const drafts: BindingDraft[] = [];
  for (const [index, entry] of preset.bindings.entries()) {
    for (const loopVars of combinations(entry.repeat)) {
      const vars = { ...baseVars, ...loopVars };
      const where = `preset "${preset.id}" entry ${index}`;
      const controlId = substituteString(entry.control, vars);
      const control = controls.get(String(controlId));
      if (!control) throw new Error(`${where}: unknown control "${String(controlId)}"`);
      const draft: Record<string, unknown> = {
        surfaceId,
        input: control.input,
        command: entry.command,
        args: substitute(entry.args, vars),
        behavior: entry.behavior,
      };
      if (entry.options) draft['options'] = entry.options;
      if (entry.feedback) {
        const led = control.led;
        const kind = feedbackKindOf(led, control.input);
        if (
          !led &&
          control.input.kind !== 'midi-note' &&
          control.input.kind !== 'midi-cc' &&
          control.input.kind !== 'midi-pitchbend'
        ) {
          throw new Error(`${where}: control "${control.id}" cannot show feedback`);
        }
        const number = led?.number ?? control.input.number;
        const channel = led?.channel ?? control.input.channel;
        const source = feedbackSourceSchema.safeParse(substitute(entry.feedback.source, vars));
        if (!source.success)
          throw new Error(`${where}: bad feedback source: ${source.error.message}`);
        const feedback: Record<string, unknown> = { kind, source: source.data };
        if (number !== undefined) feedback['number'] = number;
        if (channel !== undefined) feedback['channel'] = channel;
        if (entry.feedback.on) feedback['on'] = entry.feedback.on satisfies FeedbackLevel;
        if (entry.feedback.off) feedback['off'] = entry.feedback.off satisfies FeedbackLevel;
        draft['feedback'] = feedback;
      }
      const parsed = bindingDraftSchema.safeParse(draft);
      if (!parsed.success) throw new Error(`${where}: ${parsed.error.message}`);
      drafts.push(parsed.data);
    }
  }
  return drafts;
}
