import { EventEmitter } from 'node:events';
import { EnttecParser, buildEnttecMessage } from '../src/index.js';
import type { SerialPortLike } from '../src/index.js';

export interface Written {
  label: number;
  data: Uint8Array;
}

/** A serial port double: records what the driver writes and lets the test push widget bytes. */
export class FakePort extends EventEmitter implements SerialPortLike {
  written: Written[] = [];
  /** When false, write callbacks are held until `completeWrites()`. */
  autoComplete = true;
  closeCount = 0;
  private callbacks: ((error?: Error | null) => void)[] = [];
  private readonly parser = new EnttecParser((label, data) => {
    const message = { label, data: Uint8Array.from(data) };
    this.written.push(message);
    this.onMessage?.(message);
  });
  /** Hook to answer requests like a widget would. */
  onMessage: ((message: Written) => void) | null = null;

  write(data: Uint8Array, callback?: (error?: Error | null) => void): boolean {
    this.parser.push(Uint8Array.from(data)); // copy: the driver reuses its buffer after the callback
    if (callback) {
      if (this.autoComplete) queueMicrotask(() => callback(null));
      else this.callbacks.push(callback);
    }
    return true;
  }

  completeWrites(): void {
    for (const cb of this.callbacks.splice(0)) cb(null);
  }

  close(callback?: (error?: Error | null) => void): void {
    this.closeCount++;
    queueMicrotask(() => {
      callback?.(null);
      this.emit('close');
    });
  }

  /** Bytes arriving from the widget. */
  push(label: number, data: ArrayLike<number> = []): void {
    this.emit('data', Uint8Array.from(buildEnttecMessage(label, data)));
  }

  of(label: number): Written[] {
    return this.written.filter((m) => m.label === label);
  }
}

/** RDM-like frame: CC 01 len ..., transaction number at index 15. */
export function rdmFrame(tn: number, length = 24): Uint8Array {
  const f = new Uint8Array(length);
  f[0] = 0xcc;
  f[1] = 0x01;
  f[2] = length - 2;
  f[15] = tn;
  return f;
}
