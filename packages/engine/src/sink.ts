/**
 * Output sink contract.
 *
 * A sink receives every universe once per frame and pushes it to a transport (sACN, Art-Net,
 * USB DMX, a test recorder, ...). Sinks live inside the engine worker so a slow transport can
 * never block the main thread.
 */

/** Per-frame information handed to {@link OutputSink.frameEnd}. The object is reused each frame. */
export interface FrameInfo {
  /** 1-based frame number for the current worker run. */
  frame: number;
  /** `dirty[u - 1] === 1` when universe `u` changed this frame. Reused each frame; do not retain. */
  dirty: Readonly<Uint8Array>;
  /** Number of universes with `dirty === 1`. */
  dirtyCount: number;
}

export interface OutputSink {
  /** Called once before the frame loop starts. Reject to abort engine start-up. */
  open(): Promise<void>;
  /**
   * Called for every universe, every frame (DMX needs continuous refresh even when nothing
   * changed). `universe` is the 1-based Beacon universe number. `data` is a live 512-byte view
   * of shared memory: it is only valid during this call, so copy it if you need to keep it.
   * Must be synchronous and fast; queue slow work yourself.
   */
  send(universe: number, data: Uint8Array): void;
  /** Called after all `send`s for a frame (e.g. to flush a sync packet). Optional. */
  frameEnd?(info: FrameInfo): void;
  /**
   * Optional: receives `EngineHost.sendSinkCommand` payloads (every sink gets every command; ignore
   * what is not yours). Answer through `SinkContext.emit`. Called between frames, never mid-frame.
   */
  onCommand?(payload: unknown): void;
  /** Called on graceful stop. Send termination packets and release resources here. */
  close(): Promise<void>;
}

/** Runtime information and helpers passed to a {@link SinkFactory}. */
export interface SinkContext {
  readonly universeCount: number;
  readonly frameRateHz: number;
  /**
   * Post a structured-cloneable payload to the host (surfaces as the host's `'sink'` event).
   * Use it for status/diagnostics, never per frame.
   */
  emit(payload: unknown): void;
}

/**
 * Contract of a sink module (`EngineConfig.sinkModule`). The worker loads the module with a
 * dynamic `import()` and calls `createSinks`. The module must be importable from the worker
 * thread (an absolute path, a `file:` URL or a package specifier).
 */
export interface SinkFactory {
  createSinks(config: unknown, context: SinkContext): OutputSink[] | Promise<OutputSink[]>;
}
