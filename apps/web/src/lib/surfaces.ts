import { ALL_COMMAND_DEFINITIONS, getCommandDefinition, inputJsonSchema } from '@beacon/core';
import type {
  AnyCommandDefinition,
  Binding,
  BindingArgs,
  BindingBehavior,
  BindingFeedback,
  BindingInput,
  FeedbackSource,
  LearnTarget,
} from '@beacon/core';
import type { SurfaceTemplate, TemplateControl } from '@beacon/surfaces';
import type { T } from '../i18n/index.js';

// ---- controls and events -----------------------------------------------------------------

/** A control's identity as events and bindings name it: `midi-note:1:36`, `osc::/1/fader3`. */
export function controlKey(input: {
  kind: string;
  channel?: number | undefined;
  number?: number | undefined;
  address?: string | undefined;
}): string {
  return `${input.kind}:${input.channel ?? ''}:${input.number ?? input.address ?? ''}`;
}

/** The same control without its MIDI channel (bindings may listen on any channel). */
export function anyChannelKey(input: Parameters<typeof controlKey>[0]): string {
  return controlKey({ ...input, channel: undefined });
}

/** The template control a binding input (or an event) belongs to, if any. */
export function controlFor(
  template: SurfaceTemplate | undefined,
  input: BindingInput | { kind: string; channel?: number; number?: number; address?: string },
): TemplateControl | undefined {
  if (!template) return undefined;
  const exact = controlKey(input);
  const loose = anyChannelKey(input);
  return (
    template.controls.find((c) => controlKey(c.input) === exact) ??
    template.controls.find((c) => anyChannelKey(c.input) === loose)
  );
}

/** Bindings that listen to `control` (same kind and number; any channel or the same one). */
export function bindingsOfControl(control: TemplateControl, bindings: readonly Binding[]) {
  return bindings.filter((binding) => {
    const input = binding.input;
    if (anyChannelKey(input) !== anyChannelKey(control.input)) return false;
    return input.channel === undefined || input.channel === control.input.channel;
  });
}

/** An event's value as 0..1 (the server may send 0..1 or raw 0..127 / 14-bit values). */
export function eventLevel(value: number): number {
  if (value <= 1) return Math.max(0, value);
  return Math.min(1, value / 127);
}

// ---- plain language ----------------------------------------------------------------------

/** "Note 36 · channel 1", "OSC /1/fader3". */
export function describeInput(t: T, input: BindingInput): string {
  const channel =
    input.channel === undefined
      ? ''
      : ` · ${t('surfaces.input.channel', { channel: input.channel })}`;
  switch (input.kind) {
    case 'midi-note':
      return t('surfaces.input.note', { number: input.number ?? 0 }) + channel;
    case 'midi-note-off':
      return t('surfaces.input.noteOff', { number: input.number ?? 0 }) + channel;
    case 'midi-cc':
      return t('surfaces.input.cc', { number: input.number ?? 0 }) + channel;
    case 'midi-pitchbend':
      return t('surfaces.input.pitchbend') + channel;
    case 'midi-program':
      return t('surfaces.input.program', { number: input.number ?? 0 }) + channel;
    case 'osc':
      return t('surfaces.input.osc', { address: input.address ?? '' });
    case 'key':
      return t('surfaces.input.key', { key: input.address ?? '' });
  }
}

function cuelistOf(args: BindingArgs): number | string | null {
  const number = args['cuelistNumber'];
  if (typeof number === 'number' || typeof number === 'string') return number;
  return null;
}

function compactArgs(args: BindingArgs): string {
  return Object.entries(args)
    .filter(([key]) => key !== 'cuelistNumber')
    .map(([key, value]) => `${key} ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');
}

/** What a command with these args does, in a sentence a volunteer can read. */
export function describeAction(t: T, command: string, args: BindingArgs): string {
  const cuelist = cuelistOf(args);
  const n = cuelist ?? '?';
  switch (command) {
    case 'cuelist.go':
      return t('surfaces.action.go', { cuelist: n });
    case 'cuelist.back':
      return t('surfaces.action.back', { cuelist: n });
    case 'cuelist.pause':
      return t('surfaces.action.pause', { cuelist: n });
    case 'cuelist.release':
      return t('surfaces.action.release', { cuelist: n });
    case 'cuelist.jump':
      return t('surfaces.action.jump', {
        cuelist: n,
        cue: typeof args['cueNumber'] === 'string' ? args['cueNumber'] : '?',
      });
    case 'cuelist.setMaster':
      return t('surfaces.action.cuelistMaster', { cuelist: n });
    case 'master.grand.set':
      return t('surfaces.action.grandMaster');
    case 'master.blackout.toggle':
      return t('surfaces.action.blackout');
    case 'tempo.tap':
      return t('surfaces.action.tapTempo');
    case 'cuelist.releaseAll':
      return t('surfaces.action.releaseAll');
    case 'playback.restoreHouseLook':
      return t('surfaces.action.restoreHouse');
    default: {
      const title = getCommandDefinition(command)?.title ?? command;
      const rest = compactArgs(args);
      const where = cuelist === null ? '' : ` (${t('surfaces.action.onCuelist', { cuelist })})`;
      return rest ? `${title}${where}: ${rest}` : `${title}${where}`;
    }
  }
}

function describeSource(t: T, source: FeedbackSource): string {
  switch (source.kind) {
    case 'cuelist.active':
      return t('surfaces.feedback.active', { cuelist: source.cuelistNumber });
    case 'cuelist.running':
      return t('surfaces.feedback.running', { cuelist: source.cuelistNumber });
    case 'cuelist.master':
      return t('surfaces.feedback.master', { cuelist: source.cuelistNumber });
    case 'master.grand':
      return t('surfaces.feedback.grand');
    case 'master.blackout':
      return t('surfaces.feedback.blackout');
    case 'tempo.beat':
      return t('surfaces.feedback.beat');
    case 'programmer.blind':
      return t('surfaces.feedback.blind');
  }
}

export function describeFeedback(t: T, feedback: BindingFeedback | undefined): string {
  return feedback ? describeSource(t, feedback.source) : '';
}

// ---- friendly targets (what the learn picker offers first) -------------------------------

export const FRIENDLY_PARAMS = ['cuelistNumber', 'cueNumber'] as const;
export type FriendlyParam = (typeof FRIENDLY_PARAMS)[number];

export type FriendlyTargetId =
  | 'go'
  | 'back'
  | 'pause'
  | 'release'
  | 'jump'
  | 'cuelistMaster'
  | 'grandMaster'
  | 'blackout'
  | 'tapTempo'
  | 'releaseAll'
  | 'restoreHouse';

export interface FriendlyTarget {
  id: FriendlyTargetId;
  command: string;
  behavior: BindingBehavior;
  /** What the operator fills in. */
  params: readonly FriendlyParam[];
}

export const FRIENDLY_TARGETS: readonly FriendlyTarget[] = [
  { id: 'go', command: 'cuelist.go', behavior: 'trigger', params: ['cuelistNumber'] },
  { id: 'back', command: 'cuelist.back', behavior: 'trigger', params: ['cuelistNumber'] },
  { id: 'pause', command: 'cuelist.pause', behavior: 'trigger', params: ['cuelistNumber'] },
  { id: 'release', command: 'cuelist.release', behavior: 'trigger', params: ['cuelistNumber'] },
  {
    id: 'jump',
    command: 'cuelist.jump',
    behavior: 'trigger',
    params: ['cuelistNumber', 'cueNumber'],
  },
  {
    id: 'cuelistMaster',
    command: 'cuelist.setMaster',
    behavior: 'fader',
    params: ['cuelistNumber'],
  },
  { id: 'grandMaster', command: 'master.grand.set', behavior: 'fader', params: [] },
  { id: 'blackout', command: 'master.blackout.toggle', behavior: 'trigger', params: [] },
  { id: 'tapTempo', command: 'tempo.tap', behavior: 'trigger', params: [] },
  { id: 'releaseAll', command: 'cuelist.releaseAll', behavior: 'trigger', params: [] },
  { id: 'restoreHouse', command: 'playback.restoreHouseLook', behavior: 'trigger', params: [] },
];

export interface FriendlyValues {
  cuelistNumber: string;
  cueNumber: string;
}

/** The learn target for a friendly choice, or `null` while a parameter is missing/invalid. */
export function buildFriendlyTarget(
  target: FriendlyTarget,
  values: FriendlyValues,
): LearnTarget | null {
  const args: BindingArgs = {};
  for (const param of target.params) {
    if (param === 'cuelistNumber') {
      const number = Number(values.cuelistNumber);
      if (!Number.isInteger(number) || number < 1 || number > 999_999) return null;
      args['cuelistNumber'] = number;
    } else {
      const cue = values.cueNumber.trim();
      if (cue === '' || cue.length > 20) return null;
      args['cueNumber'] = cue;
    }
  }
  return { command: target.command, args, behavior: target.behavior };
}

/** The friendly choice (and its values) a command + args + behavior corresponds to. */
export function friendlyFromTarget(
  target: Pick<LearnTarget, 'command' | 'args' | 'behavior'>,
): { target: FriendlyTarget; values: FriendlyValues } | null {
  const match = FRIENDLY_TARGETS.find(
    (candidate) => candidate.command === target.command && candidate.behavior === target.behavior,
  );
  if (!match) return null;
  const allowed = new Set<string>(match.params);
  if (Object.keys(target.args).some((key) => !allowed.has(key))) return null;
  const cuelist = target.args['cuelistNumber'];
  const cue = target.args['cueNumber'];
  return {
    target: match,
    values: {
      cuelistNumber: typeof cuelist === 'number' ? String(cuelist) : '',
      cueNumber: typeof cue === 'string' ? cue : '',
    },
  };
}

// ---- the advanced picker: any registry command ------------------------------------------

/** The commands a binding may run: everything except administration of this very screen. */
export function bindableCommands(): AnyCommandDefinition[] {
  return ALL_COMMAND_DEFINITIONS.filter(
    (def) =>
      def.category !== 'admin' &&
      def.category !== 'layout' &&
      !def.name.startsWith('surface.') &&
      !def.name.startsWith('binding.'),
  ).sort((a, b) => a.title.localeCompare(b.title));
}

export interface ArgField {
  name: string;
  kind: 'number' | 'integer' | 'string' | 'boolean' | 'enum';
  options?: readonly string[];
  required: boolean;
  min?: number;
  max?: number;
  /** A cuelist reference: bindings use the cuelist NUMBER (`cuelistNumber`), not its id. */
  cuelist?: boolean;
}

interface JsonProp {
  type?: unknown;
  enum?: unknown;
  minimum?: unknown;
  maximum?: unknown;
}

function fieldOf(name: string, prop: JsonProp, required: boolean): ArgField | null {
  if (name === 'cuelistId')
    return { name: 'cuelistNumber', kind: 'integer', required, cuelist: true, min: 1 };
  const base = { name, required } as const;
  const range = {
    ...(typeof prop.minimum === 'number' ? { min: prop.minimum } : {}),
    ...(typeof prop.maximum === 'number' ? { max: prop.maximum } : {}),
  };
  if (Array.isArray(prop.enum) && prop.enum.every((v) => typeof v === 'string')) {
    return { ...base, kind: 'enum', options: prop.enum };
  }
  switch (prop.type) {
    case 'integer':
      return { ...base, kind: 'integer', ...range };
    case 'number':
      return { ...base, kind: 'number', ...range };
    case 'boolean':
      return { ...base, kind: 'boolean' };
    case 'string':
      return { ...base, kind: 'string' };
    default:
      return null;
  }
}

/** The name the fader / encoder value goes to, which the operator does not type. */
export function levelArgFor(behavior: BindingBehavior): string | null {
  if (behavior === 'fader') return 'level';
  if (behavior === 'relative') return 'delta';
  return null;
}

/**
 * A simple form for a command's arguments, from its JSON Schema: one field per number, text,
 * yes/no and choice argument. `hasExtra` is true when other arguments (lists, objects) exist;
 * those are typed as JSON.
 */
export function argFields(
  def: AnyCommandDefinition,
  behavior: BindingBehavior,
): { fields: ArgField[]; hasExtra: boolean } {
  const schema = inputJsonSchema(def) as {
    properties?: Record<string, JsonProp>;
    required?: string[];
  };
  const hidden = levelArgFor(behavior);
  const fields: ArgField[] = [];
  let hasExtra = false;
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    if (name === hidden) continue;
    const field = fieldOf(name, prop, schema.required?.includes(name) ?? false);
    if (field) fields.push(field);
    else hasExtra = true;
  }
  return { fields, hasExtra };
}

export type ComposeResult = { ok: true; args: BindingArgs } | { ok: false; error: string };

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

/**
 * Turn the form values (strings) and optional extra JSON into binding args, and check them
 * against the command's own input schema (with a stand-in cuelist id and fader level).
 */
export function composeArgs(
  def: AnyCommandDefinition,
  behavior: BindingBehavior,
  fields: readonly ArgField[],
  values: Readonly<Record<string, string>>,
  extraJson: string,
): ComposeResult {
  const args: BindingArgs = {};
  for (const field of fields) {
    const text = (values[field.name] ?? '').trim();
    if (text === '') continue;
    switch (field.kind) {
      case 'number':
      case 'integer': {
        const number = Number(text);
        if (!Number.isFinite(number)) return { ok: false, error: field.name };
        args[field.name] = number;
        break;
      }
      case 'boolean':
        args[field.name] = text === 'true';
        break;
      default:
        args[field.name] = text;
    }
  }
  if (extraJson.trim() !== '') {
    try {
      const extra: unknown = JSON.parse(extraJson);
      if (typeof extra !== 'object' || extra === null || Array.isArray(extra)) {
        return { ok: false, error: 'extra' };
      }
      Object.assign(args, extra);
    } catch {
      return { ok: false, error: 'extra' };
    }
  }
  const candidate: Record<string, unknown> = { ...args };
  if (typeof candidate['cuelistNumber'] === 'number') {
    delete candidate['cuelistNumber'];
    candidate['cuelistId'] = PLACEHOLDER_ID;
  }
  const level = levelArgFor(behavior);
  if (level) candidate[level] = 0.5;
  const parsed = def.input.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    const name = where === 'cuelistId' ? 'cuelistNumber' : where;
    return { ok: false, error: `${name ? `${name}: ` : ''}${issue?.message ?? 'invalid'}` };
  }
  return { ok: true, args };
}

/** Form values (strings) for existing args. */
export function valuesFromArgs(
  fields: readonly ArgField[],
  args: BindingArgs,
): { values: Record<string, string>; extra: string } {
  const values: Record<string, string> = {};
  const rest: Record<string, unknown> = { ...args };
  for (const field of fields) {
    const value = args[field.name];
    if (value === undefined || value === null) continue;
    values[field.name] = typeof value === 'object' ? JSON.stringify(value) : String(value);
    delete rest[field.name];
  }
  return { values, extra: Object.keys(rest).length > 0 ? JSON.stringify(rest) : '' };
}

// ---- template previews -------------------------------------------------------------------

export interface PreviewGroup {
  /** `command|behavior|cue` */
  key: string;
  command: string;
  behavior: BindingBehavior;
  count: number;
  /** The first args seen, to name the action. */
  sample: BindingArgs;
  /** Distinct cuelist numbers, ascending. */
  cuelists: number[];
}

/** Group expanded bindings by what they do: "16 x GO, cuelists 1-8". */
export function groupPreview(
  drafts: readonly { command: string; behavior: BindingBehavior; args: BindingArgs }[],
): PreviewGroup[] {
  const groups = new Map<string, PreviewGroup>();
  for (const draft of drafts) {
    const cue = draft.args['cueNumber'];
    const key = `${draft.command}|${draft.behavior}|${typeof cue === 'string' ? cue : ''}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        command: draft.command,
        behavior: draft.behavior,
        count: 0,
        sample: draft.args,
        cuelists: [],
      };
      groups.set(key, group);
    }
    group.count += 1;
    const cuelist = draft.args['cuelistNumber'];
    if (typeof cuelist === 'number' && !group.cuelists.includes(cuelist))
      group.cuelists.push(cuelist);
  }
  for (const group of groups.values()) group.cuelists.sort((a, b) => a - b);
  return [...groups.values()];
}

/** "1", "1-8", "1, 3, 5" for a sorted list of cuelist numbers. */
export function formatNumberRange(numbers: readonly number[]): string {
  if (numbers.length === 0) return '';
  const first = numbers[0] as number;
  const last = numbers[numbers.length - 1] as number;
  if (numbers.length === 1) return String(first);
  if (last - first + 1 === numbers.length) return `${first}-${last}`;
  return numbers.join(', ');
}

/** Phrase for a preview group, with the cuelists it covers instead of one sample. */
export function describeGroup(t: T, group: PreviewGroup): string {
  const sample = { ...group.sample };
  if (group.cuelists.length > 1) sample['cuelistNumber'] = formatNumberRange(group.cuelists);
  return describeAction(t, group.command, sample);
}
