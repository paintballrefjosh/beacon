import { createRequire } from 'node:module';
import { matchPort, MidiPortNotFoundError, pollPorts } from './midi-driver.js';
import type {
  MidiBytesHandler,
  MidiDriver,
  MidiDriverStatus,
  MidiInputHandle,
  MidiOutputHandle,
  MidiPortList,
} from './midi-driver.js';

/** The slice of `@julusian/midi` we use (its `Input` / `Output` classes). */
export interface NativeMidiInput {
  getPortCount(): number;
  getPortName(port: number): string;
  openPort(port: number): void;
  closePort(): void;
  destroy(): void;
  ignoreTypes(sysex: boolean, timing: boolean, activeSensing: boolean): void;
  on(event: 'message', listener: (deltaTime: number, message: number[]) => void): unknown;
}
export interface NativeMidiOutput {
  getPortCount(): number;
  getPortName(port: number): string;
  openPort(port: number): void;
  closePort(): void;
  destroy(): void;
  send(message: number[]): void;
}
export interface NativeMidiModule {
  Input: new () => NativeMidiInput;
  Output: new () => NativeMidiOutput;
}

export interface RealMidiDriverOptions {
  /**
   * Load the native module. Default: `require('@julusian/midi/lazy')`, which does not throw
   * when the native addon is missing; constructing an `Input` does. Tests inject failures here.
   */
  load?: () => NativeMidiModule;
  /** Hot-plug polling interval. Default 2000 ms. */
  pollMs?: number;
}

function defaultLoad(): NativeMidiModule {
  const require = createRequire(import.meta.url);
  return require('@julusian/midi/lazy') as NativeMidiModule;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** After RtMidi fails to start, how long before it is tried again. */
const INIT_RETRY_MS = 30_000;

/**
 * MIDI through the native `@julusian/midi` (RtMidi) addon.
 *
 * The addon is loaded on first use, never at import or server start, and every failure
 * (the module cannot be loaded, e.g. no libasound; RtMidi cannot initialise, e.g. no ALSA
 * sequencer) is caught and reported as `available: false` with the error text, so the server
 * keeps running and `GET /surfaces/ports` tells the user what is wrong.
 *
 * Listing ports needs a (cached) probe `Input` and `Output`; each opened port has an
 * instance of its own.
 */
export class RealMidiDriver implements MidiDriver {
  readonly kind = 'real' as const;
  readonly #load: () => NativeMidiModule;
  readonly #pollMs: number;
  #module: NativeMidiModule | undefined;
  #loadError: string | undefined;
  #probeIn: NativeMidiInput | undefined;
  #probeOut: NativeMidiOutput | undefined;
  /** When RtMidi last failed to start, and why: it is not asked again for a while (see below). */
  #initFailure: { at: number; error: string } | undefined;
  readonly #stops = new Set<() => void>();

  constructor(options: RealMidiDriverOptions = {}) {
    this.#load = options.load ?? defaultLoad;
    this.#pollMs = options.pollMs ?? 2000;
  }

  /** Load the addon once; a failed load is remembered (the addon cannot appear while we run). */
  #native(): NativeMidiModule | undefined {
    if (this.#module) return this.#module;
    if (this.#loadError !== undefined) return undefined;
    try {
      this.#module = this.#load();
      return this.#module;
    } catch (error) {
      this.#loadError = messageOf(error);
      return undefined;
    }
  }

  status(): MidiDriverStatus {
    const { available, error } = this.listPorts();
    return { available, ...(error !== undefined ? { error } : {}) };
  }

  listPorts(): MidiPortList {
    const native = this.#native();
    if (!native) {
      return {
        available: false,
        error: this.#loadError ?? 'MIDI is unavailable',
        inputs: [],
        outputs: [],
      };
    }
    // RtMidi prints its complaint to stderr on every attempt: where it cannot start (no ALSA
    // sequencer: a container, a headless box) asking on every poll would fill the log, so a
    // failure is remembered for a while.
    const failure = this.#initFailure;
    if (failure && Date.now() - failure.at < INIT_RETRY_MS) {
      return { available: false, error: failure.error, inputs: [], outputs: [] };
    }
    try {
      this.#initFailure = undefined;
      this.#probeIn ??= new native.Input();
      this.#probeOut ??= new native.Output();
      const names = (probe: NativeMidiInput | NativeMidiOutput): string[] =>
        Array.from({ length: probe.getPortCount() }, (_unused, i) => probe.getPortName(i));
      return { available: true, inputs: names(this.#probeIn), outputs: names(this.#probeOut) };
    } catch (error) {
      // RtMidi could not initialise (no ALSA sequencer, no permission): retry after a while.
      this.#probeIn = undefined;
      this.#probeOut = undefined;
      this.#initFailure = { at: Date.now(), error: messageOf(error) };
      return { available: false, error: messageOf(error), inputs: [], outputs: [] };
    }
  }

  openInput(name: string, onBytes: MidiBytesHandler): MidiInputHandle {
    const native = this.#native();
    if (!native) throw new Error(this.#loadError ?? 'MIDI is unavailable');
    const input = new native.Input();
    try {
      const names = Array.from({ length: input.getPortCount() }, (_u, i) => input.getPortName(i));
      const index = matchPort(name, names);
      if (index < 0) throw new MidiPortNotFoundError(name);
      // SysEx (MIDI Show Control) and clock (tempo) are needed; active sensing is noise.
      input.ignoreTypes(false, false, true);
      input.on('message', (_deltaTime, message) => onBytes(Uint8Array.from(message)));
      input.openPort(index);
    } catch (error) {
      input.destroy();
      throw error;
    }
    return {
      close: () => {
        try {
          input.closePort();
        } finally {
          input.destroy();
        }
      },
    };
  }

  openOutput(name: string): MidiOutputHandle {
    const native = this.#native();
    if (!native) throw new Error(this.#loadError ?? 'MIDI is unavailable');
    const output = new native.Output();
    try {
      const names = Array.from({ length: output.getPortCount() }, (_u, i) => output.getPortName(i));
      const index = matchPort(name, names);
      if (index < 0) throw new MidiPortNotFoundError(name);
      output.openPort(index);
    } catch (error) {
      output.destroy();
      throw error;
    }
    return {
      send: (bytes) => output.send(Array.from(bytes)),
      close: () => {
        try {
          output.closePort();
        } finally {
          output.destroy();
        }
      },
    };
  }

  watchPorts(onChange: () => void): () => void {
    const stop = pollPorts(() => this.listPorts(), onChange, this.#pollMs);
    const wrapped = (): void => {
      stop();
      this.#stops.delete(wrapped);
    };
    this.#stops.add(wrapped);
    return wrapped;
  }

  close(): void {
    for (const stop of [...this.#stops]) stop();
    for (const probe of [this.#probeIn, this.#probeOut]) {
      try {
        probe?.destroy();
      } catch {
        // already gone
      }
    }
    this.#probeIn = undefined;
    this.#probeOut = undefined;
  }
}
