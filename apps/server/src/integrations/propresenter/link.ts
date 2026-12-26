import { HttpStatusError, openUpdateStream, PresenterHttp } from './http.js';
import {
  JsonStreamSplitter,
  parsePresentation,
  parseSlideIndex,
  parseStreamMessage,
  parseVersion,
  STREAM_ENDPOINTS,
} from './protocol.js';
import type { Observation, PresentationInfo, PresentationRef } from './protocol.js';

export interface LinkTiming {
  /** Polling interval of the fallback mode (4 Hz). */
  pollIntervalMs: number;
  /** First reconnect delay; doubles per failed attempt up to `backoffMaxMs`. */
  backoffInitialMs: number;
  backoffMaxMs: number;
  /** Timeout of the plain GETs. */
  requestTimeoutMs: number;
  /** How often the machine is asked for a sign of life while the (often silent) stream is open. */
  checkIntervalMs: number;
}

export const DEFAULT_LINK_TIMING: LinkTiming = {
  pollIntervalMs: 250,
  backoffInitialMs: 1000,
  backoffMaxMs: 15_000,
  requestTimeoutMs: 4000,
  checkIntervalMs: 5000,
};

export interface LinkStatus {
  state: 'connecting' | 'connected' | 'error';
  error?: string;
  version?: string;
  mode?: 'stream' | 'poll';
}

export interface LinkHandlers {
  onStatus(status: LinkStatus): void;
  /** The state found right after (re)connecting. */
  onBaseline(observation: Extract<Observation, { kind: 'slide' }>): void;
  /** A change reported by the stream or seen by polling. */
  onObservation(observation: Observation): void;
}

export interface LinkOptions {
  host: string;
  port: number;
  pollFallback: boolean;
  timing: LinkTiming;
  handlers: LinkHandlers;
  logger: { debug(obj: object, msg?: string): void };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Why a socket error happened, in words an operator understands. */
function describe(error: unknown, host: string, port: number): string {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'ECONNREFUSED')
    return `connection refused by ${host}:${port} (is the network API enabled?)`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `cannot find host ${host}`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${host} is unreachable`;
  if (code === 'ECONNRESET') return `connection to ${host}:${port} was reset`;
  return errorText(error);
}

/** Checks in a row that must fail before a machine with an open stream counts as gone. */
const MAX_FAILED_CHECKS = 2;

/** Thrown inside the link when the stream cannot be used (as opposed to dropping). */
class StreamUnavailable extends Error {}

/**
 * One connection to one ProPresenter machine. It checks `GET /version`, reads the current slide
 * (the baseline), then follows changes through the chunked update stream, or by polling when the
 * stream is unavailable and `pollFallback` is on. A machine that vanishes (sleep, a pulled cable)
 * does not close its stream, so it is also asked for a sign of life regularly. Any failure ends the session; the link waits
 * (exponential backoff) and starts a new one, until stopped.
 */
export class ProPresenterLink {
  readonly #o: LinkOptions;
  readonly #http: PresenterHttp;
  #stopped = true;
  #abort: AbortController | undefined;
  #abortStream: (() => void) | undefined;
  #loop: Promise<void> | undefined;

  constructor(options: LinkOptions) {
    this.#o = options;
    this.#http = new PresenterHttp(
      { host: options.host, port: options.port },
      options.timing.requestTimeoutMs,
    );
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#abort = new AbortController();
    this.#loop = this.#run(this.#abort.signal);
  }

  /** Stop following; resolves when the loop has ended. Safe to call twice. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort?.abort();
    this.#abortStream?.();
    await this.#loop;
    this.#http.close();
  }

  /** `GET /v1/presentation/{uuid}`: the presentation's slides. */
  async fetchPresentation(presentation: PresentationRef): Promise<PresentationInfo> {
    const body = await this.#http.getJson(
      `/v1/presentation/${encodeURIComponent(presentation.uuid)}`,
    );
    return parsePresentation(body, presentation);
  }

  /** `GET /v1/presentation/slide_index`. */
  async fetchSlideIndex(): Promise<Extract<Observation, { kind: 'slide' }>> {
    return parseSlideIndex(await this.#http.getJson('/v1/presentation/slide_index'));
  }

  // ---- session loop ------------------------------------------------------------------------

  async #run(signal: AbortSignal): Promise<void> {
    const { timing, handlers } = this.#o;
    let delay = timing.backoffInitialMs;
    while (!signal.aborted) {
      handlers.onStatus({ state: 'connecting' });
      try {
        await this.#session(signal, () => {
          delay = timing.backoffInitialMs;
        });
        if (signal.aborted) return;
      } catch (error) {
        if (signal.aborted) return;
        const message = describe(error, this.#o.host, this.#o.port);
        this.#o.logger.debug({ err: error, host: this.#o.host }, 'ProPresenter link failed');
        handlers.onStatus({ state: 'error', error: message });
        await sleep(delay, signal);
        delay = Math.min(delay * 2, timing.backoffMaxMs);
      }
    }
  }

  async #session(signal: AbortSignal, connected: () => void): Promise<void> {
    const { handlers } = this.#o;
    const version = parseVersion(await this.#http.getJson('/version'));
    const baseline = await this.fetchSlideIndex();
    if (signal.aborted) return;
    connected();
    handlers.onStatus({ state: 'connected', version });
    handlers.onBaseline(baseline);
    try {
      await this.#stream(signal);
    } catch (error) {
      if (!(error instanceof StreamUnavailable)) throw error;
      if (!this.#o.pollFallback) throw error;
      this.#o.logger.debug({ err: error }, 'ProPresenter update stream unavailable, polling');
      handlers.onStatus({ state: 'connected', version, mode: 'poll' });
      await this.#poll(signal, baseline);
    }
  }

  /**
   * Follow the update stream until it breaks (throws) or the link stops. A failure before any
   * 2xx response means the stream is unavailable (StreamUnavailable); after that it is a drop.
   */
  #stream(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let established = false;
      const checks = new AbortController();
      const splitter = new JsonStreamSplitter();
      const done = (error?: Error): void => {
        this.#abortStream = undefined;
        signal.removeEventListener('abort', onAbort);
        checks.abort();
        if (error) reject(error);
        else resolve();
      };
      const onAbort = (): void => {
        this.#abortStream?.();
        done();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#abortStream = openUpdateStream(
        { host: this.#o.host, port: this.#o.port },
        STREAM_ENDPOINTS,
        {
          onResponse: (status) => {
            if (status >= 200 && status < 300) {
              established = true;
              this.#o.handlers.onStatus({ state: 'connected', mode: 'stream' });
              void this.#watch(checks.signal, (error) => {
                this.#abortStream?.();
                done(error);
              });
            }
          },
          onData: (chunk) => {
            try {
              for (const text of splitter.push(chunk)) {
                const observation = parseStreamMessage(JSON.parse(text) as unknown);
                if (observation) this.#o.handlers.onObservation(observation);
              }
            } catch (error) {
              // A message we cannot read is skipped; the stream itself is still fine.
              this.#o.logger.debug(
                { err: error },
                'ignoring unreadable ProPresenter stream message',
              );
            }
          },
          onEnd: (error) => {
            if (established) done(error ?? new Error('update stream ended'));
            else if (error instanceof HttpStatusError) {
              done(new StreamUnavailable(error.message));
            } else done(new StreamUnavailable(errorText(error)));
          },
        },
      );
    });
  }

  /** Ask for a sign of life until `signal` aborts; calls `gone` when it stops answering. */
  async #watch(signal: AbortSignal, gone: (error: Error) => void): Promise<void> {
    let failed = 0;
    while (!signal.aborted) {
      await sleep(this.#o.timing.checkIntervalMs, signal);
      if (signal.aborted) return;
      try {
        await this.#http.getJson('/version');
        failed = 0;
      } catch (error) {
        // An error status is an answer too: the machine is there.
        failed = error instanceof HttpStatusError ? 0 : failed + 1;
        if (failed >= MAX_FAILED_CHECKS && !signal.aborted) {
          gone(new Error(`${this.#o.host} stopped answering`));
          return;
        }
      }
    }
  }

  /** Poll `slide_index`; reports a change whenever the answer differs from the last one. */
  async #poll(signal: AbortSignal, first: Extract<Observation, { kind: 'slide' }>): Promise<void> {
    let last = key(first);
    while (!signal.aborted) {
      await sleep(this.#o.timing.pollIntervalMs, signal);
      if (signal.aborted) return;
      const observation = await this.fetchSlideIndex();
      const now = key(observation);
      if (now !== last) {
        last = now;
        this.#o.handlers.onObservation(observation);
      }
    }
  }
}

const key = (o: Extract<Observation, { kind: 'slide' }>): string =>
  `${o.presentation?.uuid ?? ''}#${o.index ?? ''}`;

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
