import { Worker } from 'node:worker_threads';
import { BeaconError } from '@beacon/core';
import type { ImportJobName, ImportJobs, ImportReply, ImportRequest } from './jobs.js';

const IS_SOURCE_MODE = import.meta.url.endsWith('.ts');
const WORKER_URL = new URL(
  IS_SOURCE_MODE ? './worker-bootstrap.mjs' : './worker.js',
  import.meta.url,
);

/** A file that takes longer than this is given up on. */
const JOB_TIMEOUT_MS = 60_000;
/** The worker is kept this long after its last job (many files are often imported in a row). */
const IDLE_MS = 30_000;
/** Files waiting for their turn. */
const MAX_QUEUED = 32;
const MAX_HEAP_MB = 1024;

interface QueuedJob {
  request: ImportRequest;
  resolve: (output: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Converts uploaded files in a worker thread, one at a time. A file that takes too long, or that
 * breaks the worker, fails on its own: the next one gets a fresh worker.
 */
export class ImportWorker {
  #worker: Worker | undefined;
  #current: QueuedJob | undefined;
  #timer: NodeJS.Timeout | undefined;
  #nextId = 1;
  #closed = false;
  readonly #queue: QueuedJob[] = [];
  readonly #options: { timeoutMs?: number };

  constructor(options: { timeoutMs?: number } = {}) {
    this.#options = options;
  }

  run<K extends ImportJobName>(
    name: K,
    input: ImportJobs[K]['input'],
  ): Promise<ImportJobs[K]['output']> {
    if (this.#closed) return Promise.reject(BeaconError.conflict('Beacon is shutting down'));
    if (this.#queue.length >= MAX_QUEUED) {
      return Promise.reject(
        BeaconError.conflict('Too many files are being imported. Try again in a moment.'),
      );
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({
        request: { id: this.#nextId++, name, input },
        resolve: resolve as (output: unknown) => void,
        reject,
      });
      this.#next();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    const error = BeaconError.conflict('Beacon is shutting down');
    for (const job of this.#queue.splice(0)) job.reject(error);
    await this.#drop(error);
  }

  #next(): void {
    if (this.#current || this.#closed) return;
    const job = this.#queue.shift();
    clearTimeout(this.#timer);
    if (!job) {
      this.#timer = setTimeout(() => void this.#drop(), IDLE_MS).unref();
      return;
    }
    this.#current = job;
    try {
      this.#worker ??= this.#spawn();
      this.#worker.ref();
      this.#worker.postMessage(job.request);
    } catch (error) {
      void this.#drop(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.#timer = setTimeout(
      () => void this.#drop(BeaconError.validation('The file takes too long to read')),
      this.#options.timeoutMs ?? JOB_TIMEOUT_MS,
    );
  }

  #spawn(): Worker {
    const worker = new Worker(WORKER_URL, {
      name: 'beacon-import',
      resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
      // Source mode: see `EngineHost.spawn`.
      ...(IS_SOURCE_MODE
        ? {
            execArgv: [
              ...process.execArgv,
              '--conditions=@beacon/source',
              '--disable-warning=ExperimentalWarning',
            ],
          }
        : {}),
    });
    worker.on('message', (reply: ImportReply) => {
      const job = this.#current;
      if (this.#worker !== worker || job?.request.id !== reply.id) return;
      this.#current = undefined;
      worker.unref();
      if (reply.ok) job.resolve(reply.output);
      else job.reject(BeaconError.fromShape(reply.error));
      this.#next();
    });
    const failed = (reason: string): void => {
      if (this.#worker !== worker) return;
      void this.#drop(BeaconError.validation(`The file could not be read (${reason})`));
    };
    worker.on('error', (error: NodeJS.ErrnoException) =>
      failed(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'it needs too much memory' : error.message,
      ),
    );
    worker.on('exit', () => failed('the import stopped'));
    return worker;
  }

  /** Stop the worker, failing the job it was on, and go on with the next one. */
  async #drop(error?: Error): Promise<void> {
    clearTimeout(this.#timer);
    const worker = this.#worker;
    const job = this.#current;
    this.#worker = undefined;
    this.#current = undefined;
    if (job) job.reject(error ?? new Error('the import worker stopped'));
    if (this.#queue.length > 0) this.#next();
    await worker?.terminate();
  }
}
