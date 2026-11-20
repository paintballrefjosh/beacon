import { matchPort, MidiPortNotFoundError } from './midi-driver.js';
import type {
  MidiBytesHandler,
  MidiDriver,
  MidiDriverStatus,
  MidiInputHandle,
  MidiOutputHandle,
  MidiPortList,
} from './midi-driver.js';

interface FakeDevice {
  /** The device sends (we have an input port for it). */
  hasInput: boolean;
  /** The device receives (we have an output port for it). */
  hasOutput: boolean;
  sent: Uint8Array[];
}

/** Default virtual devices of `BEACON_FAKE_MIDI=1`. */
export const FAKE_DEV_DEVICES: readonly string[] = [
  'APC mini mk2 Control',
  'Beacon Virtual Controller',
];

/**
 * An in-memory MIDI driver: devices are plugged and removed by code, `inject` plays the part of
 * a device sending bytes, and everything the server sends to a device is recorded.
 *
 * Used by the tests, and in development with `BEACON_FAKE_MIDI=1` (virtual ports, see
 * `GET/POST /surfaces/fake/...` in `routes-surfaces.ts`) so the web UI and e2e tests can be
 * exercised without hardware.
 */
export class FakeMidiDriver implements MidiDriver {
  readonly kind = 'fake' as const;
  readonly #devices = new Map<string, FakeDevice>();
  readonly #inputs = new Map<string, Set<MidiBytesHandler>>();
  readonly #watchers = new Set<() => void>();
  #unavailable: string | undefined;

  constructor(devices: readonly string[] = []) {
    for (const name of devices) this.plug(name);
  }

  /** Make a device appear (both an input and an output port named `name`). */
  plug(name: string, ports: { input?: boolean; output?: boolean } = {}): void {
    const device = this.#devices.get(name);
    this.#devices.set(name, {
      hasInput: ports.input ?? true,
      hasOutput: ports.output ?? true,
      sent: device?.sent ?? [],
    });
    this.#notify();
  }

  /** Remove a device: its handles stop delivering and sending throws. */
  unplug(name: string): void {
    this.#inputs.delete(name);
    if (this.#devices.delete(name)) this.#notify();
  }

  /** Simulate a machine without MIDI (`listPorts` reports `available: false`). */
  setUnavailable(error: string | undefined): void {
    this.#unavailable = error;
    this.#notify();
  }

  /** The device sends these bytes (a message, or a whole SysEx F0..F7). */
  inject(name: string, bytes: ArrayLike<number>): void {
    const device = this.#devices.get(name);
    if (!device?.hasInput) return;
    const data = Uint8Array.from(bytes);
    for (const handler of [...(this.#inputs.get(name) ?? [])]) handler(data);
  }

  /** Everything the server sent to the device since the last {@link clearSent}. */
  sent(name: string): Uint8Array[] {
    return [...(this.#devices.get(name)?.sent ?? [])];
  }

  clearSent(name?: string): void {
    for (const [key, device] of this.#devices)
      if (name === undefined || key === name) device.sent = [];
  }

  /** How many input handles are open on a device. */
  openInputs(name: string): number {
    return this.#inputs.get(name)?.size ?? 0;
  }

  #notify(): void {
    for (const watcher of [...this.#watchers]) watcher();
  }

  status(): MidiDriverStatus {
    return this.#unavailable === undefined
      ? { available: true }
      : { available: false, error: this.#unavailable };
  }

  listPorts(): MidiPortList {
    if (this.#unavailable !== undefined) {
      return { available: false, error: this.#unavailable, inputs: [], outputs: [] };
    }
    const entries = [...this.#devices];
    return {
      available: true,
      inputs: entries.filter(([, d]) => d.hasInput).map(([n]) => n),
      outputs: entries.filter(([, d]) => d.hasOutput).map(([n]) => n),
    };
  }

  #find(name: string, kind: 'hasInput' | 'hasOutput'): string {
    if (this.#unavailable !== undefined) throw new Error(this.#unavailable);
    const names = [...this.#devices].filter(([, d]) => d[kind]).map(([n]) => n);
    const index = matchPort(name, names);
    if (index < 0) throw new MidiPortNotFoundError(name);
    return names[index] as string;
  }

  openInput(name: string, onBytes: MidiBytesHandler): MidiInputHandle {
    const device = this.#find(name, 'hasInput');
    const set = this.#inputs.get(device) ?? new Set<MidiBytesHandler>();
    this.#inputs.set(device, set);
    set.add(onBytes);
    return {
      close: () => {
        set.delete(onBytes);
      },
    };
  }

  openOutput(name: string): MidiOutputHandle {
    const device = this.#find(name, 'hasOutput');
    let open = true;
    return {
      send: (bytes) => {
        const target = this.#devices.get(device);
        if (!open || !target?.hasOutput) throw new Error(`MIDI port "${device}" is gone`);
        target.sent.push(Uint8Array.from(bytes));
      },
      close: () => {
        open = false;
      },
    };
  }

  watchPorts(onChange: () => void): () => void {
    this.#watchers.add(onChange);
    return () => {
      this.#watchers.delete(onChange);
    };
  }

  close(): void {
    this.#watchers.clear();
    this.#inputs.clear();
  }
}
