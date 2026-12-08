/**
 * The seam between the surface runtime and MIDI hardware. The real implementation
 * (`real-midi-driver.ts`) wraps the native `@julusian/midi` addon, loaded lazily so a machine
 * without MIDI support (no ALSA, a container, CI) still runs the server; `fake-midi-driver.ts`
 * is the in-memory driver for tests and for `BEACON_FAKE_MIDI=1` development.
 */

export interface MidiPortList {
  /** False when MIDI cannot be used on this machine; `error` says why. */
  available: boolean;
  error?: string;
  /** Names of the ports the machine can receive from (devices' outputs), as the OS lists them. */
  inputs: string[];
  /** Names of the ports the machine can send to (devices' inputs). */
  outputs: string[];
}

export interface MidiDriverStatus {
  available: boolean;
  error?: string;
}

/** Receives the raw bytes of one chunk from a port (one message; a whole SysEx for SysEx). */
export type MidiBytesHandler = (bytes: Uint8Array) => void;

export interface MidiInputHandle {
  close(): void;
}

export interface MidiOutputHandle {
  /** Throws if the port is gone. */
  send(bytes: Uint8Array): void;
  close(): void;
}

export interface MidiDriver {
  /** `real` talks to hardware; `fake` is the in-memory development/test driver. */
  readonly kind: 'real' | 'fake';
  /** Whether MIDI works at all (cheap; loads the native addon on first use). */
  status(): MidiDriverStatus;
  /** The ports present right now. Never throws: problems become `available: false`. */
  listPorts(): MidiPortList;
  /** Open an input port by name (a hot-plug rename is tolerated, see {@link matchPort}). Throws if absent. */
  openInput(name: string, onBytes: MidiBytesHandler): MidiInputHandle;
  /** Open an output port by name. Throws if absent. */
  openOutput(name: string): MidiOutputHandle;
  /**
   * Call `onChange` whenever the set of ports (or availability) changes: devices plugged in or
   * removed. The real driver polls (RtMidi has no hot-plug notification); returns a stop function.
   */
  watchPorts(onChange: () => void): () => void;
  /** Release everything (probe handles, timers). */
  close(): void;
  /** The machine's own driver when this one wraps it (Network MIDI): the fake dev routes need it. */
  readonly base?: MidiDriver;
}

/** Thrown by `openInput`/`openOutput` when no port has that name. */
export class MidiPortNotFoundError extends Error {
  constructor(readonly portName: string) {
    super(`MIDI port "${portName}" not found`);
    this.name = 'MidiPortNotFoundError';
  }
}

/**
 * A name stripped of what the OS changes between plugs: ALSA's trailing client:port numbers
 * (`APC mini mk2 MIDI 1 28:0`), Windows' leading port index (`2- APC mini mk2`).
 */
export function portKey(name: string): string {
  return name
    .replace(/\s+\d+:\d+$/, '')
    .replace(/^\d+-\s*/, '')
    .trim()
    .toLowerCase();
}

/**
 * Find the port a surface refers to: an exact name match first, then a match ignoring the parts
 * the OS renumbers on every plug. Returns the index into `available`, or -1.
 */
export function matchPort(wanted: string, available: readonly string[]): number {
  const exact = available.indexOf(wanted);
  if (exact >= 0) return exact;
  const key = portKey(wanted);
  return available.findIndex((name) => portKey(name) === key);
}

/**
 * Poll `list` every `intervalMs` and call `onChange` when the result differs. The timer is
 * unref'd so it never keeps the process alive. Returns a stop function.
 */
export function pollPorts(
  list: () => MidiPortList,
  onChange: () => void,
  intervalMs: number,
): () => void {
  const signature = (l: MidiPortList): string => JSON.stringify([l.available, l.inputs, l.outputs]);
  let last = signature(list());
  const timer = setInterval(() => {
    const next = signature(list());
    if (next === last) return;
    last = next;
    onChange();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
