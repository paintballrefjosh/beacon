import type { OutputSink, SinkContext } from '@beacon/engine';

/**
 * Test sink module for the engine worker. `config.mode`:
 * - `throw`: `send` throws on every frame (the engine counts sink errors and reports them);
 * - `exit`: the worker exits 20 frames after it starts (the watchdog restarts it).
 */
export function createSinks(config: unknown, _context: SinkContext): OutputSink[] {
  const mode = (config as { mode?: string }).mode;
  let frames = 0;
  return [
    {
      open: () => Promise.resolve(),
      send() {
        if (mode === 'throw') throw new Error('sink exploded');
      },
      frameEnd() {
        if (mode === 'exit' && ++frames === 20) process.exit(3);
      },
      close: () => Promise.resolve(),
    },
  ];
}
