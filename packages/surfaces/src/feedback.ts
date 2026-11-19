import type { Binding, FeedbackLevel, FeedbackSource, Surface, SurfaceId } from '@beacon/core';
import { bytesToHex, encodeMidi, PITCH_BEND_MAX } from './midi.js';
import type { MidiMessage } from './midi.js';
import { oscFloat } from './osc.js';
import type { OscArg } from './osc.js';
import { feedbackStyleFor } from './template.js';
import type { SurfaceTemplate } from './template.js';
import { getTemplate as getBuiltInTemplate } from './templates/index.js';

/**
 * Feedback: turn the playback state into LED / motor-fader / OSC output for every binding that
 * has `feedback`, and send only what changed.
 *
 * What a boolean source shows is `binding.feedback.on`/`off` if set, else the surface
 * template's style for that source kind (for the APC mini mk2: green/orange/red velocities,
 * and the MIDI channel selects brightness or pulsing), else 127/0. Numeric sources
 * (`cuelist.master`, `master.grand`) send their 0..1 level as 0..127 (14-bit for pitch bend,
 * a float for OSC). `tempo.beat` is on during the first quarter of each beat.
 */

export interface FeedbackState {
  cuelists: readonly {
    number: number;
    /** Has an active cue. */
    active: boolean;
    /** A cue transition (fade) is in progress. */
    running: boolean;
    /** Master level 0..1. */
    master: number;
  }[];
  grandMaster: number;
  blackout: boolean;
  /** Position inside the beat, 0..1 (0 on the beat). */
  beatPhase: number;
  blind: boolean;
}

/** Everything off: use with {@link FeedbackEngine.refresh} to blank a surface. */
export const EMPTY_FEEDBACK_STATE: FeedbackState = {
  cuelists: [],
  grandMaster: 0,
  blackout: false,
  beatPhase: 1,
  blind: false,
};

/** The beat flashes for this fraction of each beat. */
export const BEAT_FLASH_FRACTION = 0.25;

export type FeedbackOutput =
  | {
      transport: 'midi';
      surfaceId: SurfaceId;
      bindingId: Binding['id'];
      /** Identifies the LED/fader on its surface (for diffing). */
      key: string;
      message: MidiMessage;
      bytes: Uint8Array;
    }
  | {
      transport: 'osc';
      surfaceId: SurfaceId;
      bindingId: Binding['id'];
      key: string;
      address: string;
      args: OscArg[];
    };

type SourceValue = { kind: 'bool'; on: boolean } | { kind: 'level'; level: number };

const clamp01 = (n: number): number => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));

/** The value of a feedback source in `state`. A cuelist the show does not have is off / 0. */
export function feedbackSourceValue(source: FeedbackSource, state: FeedbackState): SourceValue {
  const cuelist = (n: number) => state.cuelists.find((c) => c.number === n);
  switch (source.kind) {
    case 'cuelist.active':
      return { kind: 'bool', on: cuelist(source.cuelistNumber)?.active ?? false };
    case 'cuelist.running':
      return { kind: 'bool', on: cuelist(source.cuelistNumber)?.running ?? false };
    case 'cuelist.master':
      return { kind: 'level', level: clamp01(cuelist(source.cuelistNumber)?.master ?? 0) };
    case 'master.grand':
      return { kind: 'level', level: clamp01(state.grandMaster) };
    case 'master.blackout':
      return { kind: 'bool', on: state.blackout };
    case 'tempo.beat':
      return { kind: 'bool', on: state.beatPhase < BEAT_FLASH_FRACTION };
    case 'programmer.blind':
      return { kind: 'bool', on: state.blind };
  }
}

export type TemplateLookup = (templateId: string) => SurfaceTemplate | undefined;

function levelFor(
  binding: Binding,
  template: SurfaceTemplate | undefined,
  source: FeedbackSource,
  on: boolean,
): FeedbackLevel {
  const fb = binding.feedback;
  const style = feedbackStyleFor(template, source.kind);
  return on ? (fb?.on ?? style.on) : (fb?.off ?? style.off);
}

/** The output one binding wants right now, or null if it has no usable feedback target. */
export function feedbackForBinding(
  binding: Binding,
  template: SurfaceTemplate | undefined,
  state: FeedbackState,
): FeedbackOutput | null {
  const fb = binding.feedback;
  if (!fb) return null;
  const value = feedbackSourceValue(fb.source, state);
  const baseChannel = fb.channel ?? binding.input.channel ?? 1;
  const number = fb.number ?? binding.input.number;
  const surfaceId = binding.surfaceId;

  if (fb.kind === 'osc') {
    const address = fb.address;
    if (address === undefined) return null;
    const args = [oscFloat(value.kind === 'bool' ? (value.on ? 1 : 0) : value.level)];
    return {
      transport: 'osc',
      surfaceId,
      bindingId: binding.id,
      key: `${surfaceId}|osc|${address}`,
      address,
      args,
    };
  }

  let message: MidiMessage;
  if (fb.kind === 'midi-pitchbend') {
    const level = value.kind === 'level' ? value.level : value.on ? 1 : 0;
    message = {
      type: 'pitchBend',
      channel: baseChannel,
      value: Math.round(level * PITCH_BEND_MAX),
    };
  } else {
    if (number === undefined) return null;
    let data: number;
    let channel = baseChannel;
    if (value.kind === 'bool') {
      const level = levelFor(binding, template, fb.source, value.on);
      data = level.value;
      channel = level.channel ?? baseChannel;
    } else {
      data = Math.round(value.level * 127);
    }
    message =
      fb.kind === 'midi-note'
        ? { type: 'noteOn', channel, note: number, velocity: data }
        : { type: 'cc', channel, controller: number, value: data };
  }
  const slot = message.type === 'pitchBend' ? 'pb' : String(number);
  return {
    transport: 'midi',
    surfaceId,
    bindingId: binding.id,
    key: `${surfaceId}|${fb.kind}|${baseChannel}|${slot}`,
    message,
    bytes: encodeMidi(message),
  };
}

function signature(output: FeedbackOutput): string {
  return output.transport === 'midi'
    ? bytesToHex(output.bytes)
    : JSON.stringify(output.args.map((a) => ('value' in a ? a.value : a.type)));
}

/** Everything the bindings want shown right now (later bindings win a shared LED). */
export function computeFeedback(
  bindings: readonly Binding[],
  state: FeedbackState,
  surfaces: ReadonlyMap<string, Pick<Surface, 'enabled' | 'templateId'>>,
  getTemplate: TemplateLookup = getBuiltInTemplate,
): FeedbackOutput[] {
  const byKey = new Map<string, FeedbackOutput>();
  for (const binding of bindings) {
    if (!binding.feedback) continue;
    const surface = surfaces.get(binding.surfaceId);
    if (surface?.enabled === false) continue;
    const template = surface?.templateId ? getTemplate(surface.templateId) : undefined;
    const output = feedbackForBinding(binding, template, state);
    if (output) byKey.set(output.key, output);
  }
  return [...byKey.values()];
}

export interface FeedbackEngineOptions {
  getTemplate?: TemplateLookup;
  /** `update` resends everything when this long has passed since the last full send. Default 10 s; 0 disables. */
  refreshIntervalMs?: number;
}

/**
 * Keeps what was last sent so only changes go out. Feed it the state whenever it changes (or
 * on a timer); pass the clock to `update` to get the periodic full refresh (LEDs can be
 * knocked out by a surface reconnecting or switching mode).
 */
export class FeedbackEngine {
  private bindings: readonly Binding[] = [];
  private surfaces = new Map<string, Pick<Surface, 'enabled' | 'templateId'>>();
  private sent = new Map<string, string>();
  private lastFullAt = Number.NEGATIVE_INFINITY;
  private readonly getTemplate: TemplateLookup;
  private readonly refreshIntervalMs: number;

  constructor(options: FeedbackEngineOptions = {}) {
    this.getTemplate = options.getTemplate ?? getBuiltInTemplate;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 10_000;
  }

  /** Replace the bindings; the next `update` sends whatever differs from what was sent. */
  setBindings(bindings: readonly Binding[]): void {
    this.bindings = bindings;
  }

  setSurfaces(surfaces: readonly Pick<Surface, 'id' | 'enabled' | 'templateId'>[]): void {
    this.surfaces = new Map(
      surfaces.map((s) => [s.id, { enabled: s.enabled, templateId: s.templateId }]),
    );
  }

  /** Forget what was sent (for one surface or all), e.g. after a device reconnected. */
  invalidate(surfaceId?: string): void {
    if (surfaceId === undefined) {
      this.sent.clear();
      return;
    }
    for (const key of [...this.sent.keys()]) {
      if (key.startsWith(`${surfaceId}|`)) this.sent.delete(key);
    }
  }

  /** Everything, whether or not it changed. */
  refresh(state: FeedbackState, nowMs?: number): FeedbackOutput[] {
    const all = computeFeedback(this.bindings, state, this.surfaces, this.getTemplate);
    this.sent = new Map(all.map((o) => [o.key, signature(o)]));
    if (nowMs !== undefined) this.lastFullAt = nowMs;
    return all;
  }

  /** Only the outputs that differ from what was last sent (all of them on a periodic refresh). */
  update(state: FeedbackState, nowMs?: number): FeedbackOutput[] {
    if (
      nowMs !== undefined &&
      this.refreshIntervalMs > 0 &&
      nowMs - this.lastFullAt >= this.refreshIntervalMs
    ) {
      return this.refresh(state, nowMs);
    }
    const out: FeedbackOutput[] = [];
    for (const output of computeFeedback(this.bindings, state, this.surfaces, this.getTemplate)) {
      const sig = signature(output);
      if (this.sent.get(output.key) !== sig) {
        this.sent.set(output.key, sig);
        out.push(output);
      }
    }
    return out;
  }
}
