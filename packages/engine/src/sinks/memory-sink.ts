import { CHANNELS_PER_UNIVERSE } from '../shared.js';
import type { FrameInfo, OutputSink, SinkContext } from '../sink.js';

export interface MemorySinkConfig {
  /** Keep at most this many recorded frames in `MemorySink.frames` (default 256). */
  maxFrames?: number;
  /** Report frames that changed to the host through `context.emit` (default true). */
  report?: boolean;
}

/** A frame in which at least one universe changed. */
export interface RecordedFrame {
  frame: number;
  universes: { universe: number; data: Uint8Array }[];
}

/** Payloads this sink posts to the host (received as the host's `'sink'` event). */
export type MemorySinkMessage =
  | { kind: 'memory-frame'; frame: number; universes: { universe: number; data: Uint8Array }[] }
  | { kind: 'memory-closed'; frames: number; sends: number };

/**
 * Test sink: records every frame in which a universe changed (plus the first frame), keeps
 * them in memory and, by default, reports each one to the host so tests running in the main
 * thread can assert on what actually reached the output stage.
 */
export class MemorySink implements OutputSink {
  readonly frames: RecordedFrame[] = [];
  /** `send` calls seen. */
  sends = 0;
  /** `frameEnd` calls seen. */
  frameCount = 0;
  opened = false;
  closed = false;

  private readonly last: Uint8Array[] = [];
  private pending: { universe: number; data: Uint8Array }[] = [];
  private readonly maxFrames: number;
  private readonly report: boolean;
  private readonly context: SinkContext | undefined;

  constructor(context?: SinkContext, config: MemorySinkConfig = {}) {
    this.context = context;
    this.maxFrames = config.maxFrames ?? 256;
    this.report = config.report ?? true;
  }

  open(): Promise<void> {
    this.opened = true;
    return Promise.resolve();
  }

  send(universe: number, data: Uint8Array): void {
    this.sends++;
    const previous = this.last[universe - 1];
    if (previous === undefined || !sameBytes(previous, data)) {
      const copy = new Uint8Array(CHANNELS_PER_UNIVERSE);
      copy.set(data);
      this.last[universe - 1] = copy;
      this.pending.push({ universe, data: copy });
    }
  }

  frameEnd(info: FrameInfo): void {
    this.frameCount++;
    if (this.pending.length === 0) return;
    const universes = this.pending;
    this.pending = [];
    this.frames.push({ frame: info.frame, universes });
    if (this.frames.length > this.maxFrames) this.frames.shift();
    if (this.report && this.context) {
      const message: MemorySinkMessage = { kind: 'memory-frame', frame: info.frame, universes };
      this.context.emit(message);
    }
  }

  close(): Promise<void> {
    this.closed = true;
    if (this.report && this.context) {
      const message: MemorySinkMessage = {
        kind: 'memory-closed',
        frames: this.frameCount,
        sends: this.sends,
      };
      this.context.emit(message);
    }
    return Promise.resolve();
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < CHANNELS_PER_UNIVERSE; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Sink module contract: `createSinks`. */
export function createSinks(config: unknown, context: SinkContext): OutputSink[] {
  return [new MemorySink(context, config ?? {})];
}
