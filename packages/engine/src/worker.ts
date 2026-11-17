import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { HostToWorker, WorkerInit, WorkerToHost } from './messages.js';
import { EngineRuntime, errorText } from './runtime.js';
import type { OutputSink, SinkContext, SinkFactory } from './sink.js';

/**
 * Engine worker entry (runs inside a `worker_threads` Worker). A thin shell around
 * {@link EngineRuntime}: it loads the sink module, wires `parentPort`, and reports fatal
 * start-up errors. See README "Worker loading" for how this file is located in source and
 * built mode.
 */

const port = parentPort;
if (!port) throw new Error('worker.ts must run inside a worker thread');

const init = workerData as WorkerInit;
const post = (message: WorkerToHost): void => {
  port.postMessage(message);
};

let runtime: EngineRuntime | null = null;
let stopping = false;
/** Control messages that arrive while sinks are still loading/opening; applied in order. */
const pending: HostToWorker[] = [];

async function loadSinks(init: WorkerInit): Promise<OutputSink[]> {
  const { sinkModule, sinkConfig, universeCount, frameRateHz } = init.config;
  if (sinkModule === null) return [];
  const specifier = isAbsolute(sinkModule) ? pathToFileURL(sinkModule).href : sinkModule;
  const mod = (await import(specifier)) as Partial<SinkFactory>;
  if (typeof mod.createSinks !== 'function') {
    throw new Error('sink module does not export createSinks()');
  }
  const context: SinkContext = {
    universeCount,
    frameRateHz,
    emit: (payload) => {
      post({ type: 'sink', payload });
    },
  };
  return await mod.createSinks(sinkConfig, context);
}

async function main(): Promise<void> {
  const sinks = await loadSinks(init);
  const rt = new EngineRuntime({
    config: init.config,
    universes: init.universes,
    header: init.header,
    sinks,
    post,
  });
  rt.applyState(init.state);
  await rt.open();
  if (stopping) {
    await rt.stop();
    return;
  }
  for (const message of pending.splice(0)) applyControl(rt, message);
  runtime = rt;
  rt.start();
  post({ type: 'ready', sinkCount: sinks.length });
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await runtime?.stop();
  post({ type: 'stopped' });
  // Closing the port lets the worker exit naturally once the sinks released their handles.
  port?.close();
}

port.on('message', (message: HostToWorker) => {
  switch (message.type) {
    case 'stop':
      void shutdown();
      break;
    case 'fault':
      injectFault(message.kind);
      break;
    default:
      if (runtime) applyControl(runtime, message);
      else pending.push(message);
  }
});

function applyControl(rt: EngineRuntime, message: HostToWorker): void {
  try {
    rt.handle(message);
  } catch (error) {
    post({ type: 'error', message: errorText(error), fatal: false });
  }
}

/** Debug hook used by the watchdog tests: make this worker die or hang. */
function injectFault(kind: 'throw' | 'exit' | 'stall'): void {
  switch (kind) {
    case 'throw':
      setImmediate(() => {
        throw new Error('injected worker fault');
      });
      break;
    case 'exit':
      process.exit(3);
      break;
    case 'stall':
      // Block the event loop forever; only `worker.terminate()` can end this.
      for (;;) {
        /* spin */
      }
  }
}

main().catch((error: unknown) => {
  post({ type: 'error', message: errorText(error), fatal: true });
  // Give the message a tick to flush, then exit non-zero so the host notices.
  setImmediate(() => process.exit(1));
});
