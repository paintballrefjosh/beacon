/**
 * Locates files that must be loaded by file URL (the worker entry and built-in sink modules).
 *
 * Source mode (`import.meta.url` ends in `.ts`: Vitest, tsx, `--conditions=@beacon/source`):
 *   worker  -> `worker-bootstrap.mjs`, which loads `worker.ts`
 *   modules -> `*.ts`
 * Built mode (`dist/*.js`):
 *   worker  -> `worker.js`
 *   modules -> `*.js`
 */

export const IS_SOURCE_MODE = import.meta.url.endsWith('.ts');

const EXT = IS_SOURCE_MODE ? 'ts' : 'js';

export const WORKER_ENTRY_URL = new URL(
  IS_SOURCE_MODE ? './worker-bootstrap.mjs' : './worker.js',
  import.meta.url,
);

/** Sink module that records frames and reports changes to the host (for tests). */
export const MEMORY_SINK_MODULE = new URL(`./sinks/memory-sink.${EXT}`, import.meta.url);

/** Sink module whose single sink discards everything. */
export const NULL_SINK_MODULE = new URL(`./sinks/null-sink.${EXT}`, import.meta.url);
