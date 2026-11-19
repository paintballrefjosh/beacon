import type { BindingInputKind } from '@beacon/core';
import type { MidiMessage } from './midi.js';
import { PITCH_BEND_MAX } from './midi.js';
import type { OscArg } from './osc.js';

/**
 * A control movement, normalized across MIDI, OSC and keyboard so the binding engine does not
 * care where it came from.
 */
export interface SurfaceInputEvent {
  surfaceId: string;
  kind: BindingInputKind;
  /** MIDI channel 1..16 (MIDI kinds only). */
  channel?: number;
  /** Note / controller / program number (MIDI kinds). */
  number?: number;
  /** 0..1: velocity/127, CC/127, pitch bend/16383, OSC float, 1 or 0 for buttons. */
  value: number;
  /** The unscaled value: velocity, CC value, 14-bit bend, program number, OSC number. */
  raw: number;
  /** OSC address or key name. */
  address?: string;
  /** The OSC arguments, when the event came from OSC. */
  args?: OscArg[];
  /**
   * The control has no release: every event is a complete press (program change, an OSC
   * message without arguments). `trigger` bindings then fire on every event.
   */
  momentary?: boolean;
}

/** Normalize a MIDI message; `null` for messages that are not controls (clock, sysex, ...). */
export function midiToInputEvent(
  surfaceId: string,
  message: MidiMessage,
): SurfaceInputEvent | null {
  switch (message.type) {
    case 'noteOn':
      return {
        surfaceId,
        kind: 'midi-note',
        channel: message.channel,
        number: message.note,
        value: message.velocity / 127,
        raw: message.velocity,
      };
    case 'noteOff':
      return {
        surfaceId,
        kind: 'midi-note',
        channel: message.channel,
        number: message.note,
        value: 0,
        raw: 0,
      };
    case 'cc':
      return {
        surfaceId,
        kind: 'midi-cc',
        channel: message.channel,
        number: message.controller,
        value: message.value / 127,
        raw: message.value,
      };
    case 'pitchBend':
      return {
        surfaceId,
        kind: 'midi-pitchbend',
        channel: message.channel,
        value: message.value / PITCH_BEND_MAX,
        raw: message.value,
      };
    case 'programChange':
      return {
        surfaceId,
        kind: 'midi-program',
        channel: message.channel,
        number: message.program,
        value: 1,
        raw: message.program,
        momentary: true,
      };
    default:
      return null;
  }
}

/**
 * Normalize an OSC message. The first numeric argument is the value (booleans `T`/`F` are 1/0);
 * floats are clamped to 0..1. A message without any value argument is a momentary press.
 */
export function oscToInputEvent(
  surfaceId: string,
  address: string,
  args: readonly OscArg[],
): SurfaceInputEvent {
  let raw: number | null = null;
  for (const arg of args) {
    if (arg.type === 'i' || arg.type === 'f' || arg.type === 'd') {
      raw = arg.value;
      break;
    }
    if (arg.type === 'T' || arg.type === 'F') {
      raw = arg.type === 'T' ? 1 : 0;
      break;
    }
  }
  const event: SurfaceInputEvent = {
    surfaceId,
    kind: 'osc',
    address,
    value: raw === null ? 1 : Math.max(0, Math.min(1, raw)),
    raw: raw ?? 1,
    args: [...args],
  };
  if (raw === null) event.momentary = true;
  return event;
}

/** A computer-keyboard key from the web UI (`down` = pressed). */
export function keyToInputEvent(surfaceId: string, key: string, down: boolean): SurfaceInputEvent {
  return { surfaceId, kind: 'key', address: key, value: down ? 1 : 0, raw: down ? 1 : 0 };
}
