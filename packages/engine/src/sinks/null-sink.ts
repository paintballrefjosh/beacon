import type { FrameInfo, OutputSink, SinkContext } from '../sink.js';

/** Discards every frame. Useful as a placeholder and for benchmarking the engine alone. */
export class NullSink implements OutputSink {
  sends = 0;
  frames = 0;

  open(): Promise<void> {
    return Promise.resolve();
  }

  send(_universe: number, _data: Uint8Array): void {
    this.sends++;
  }

  frameEnd(_info: FrameInfo): void {
    this.frames++;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Sink module contract: `createSinks`. */
export function createSinks(_config: unknown, _context: SinkContext): OutputSink[] {
  return [new NullSink()];
}
