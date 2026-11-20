import { isNetworkError } from '@beacon/client';
import { BeaconError } from '@beacon/core';
import type { CommandDescriptor } from '@beacon/core';
import type { BeaconApi, SocketLike } from './api.js';
import type { BeaconStore } from './store.js';

/** Same values as Companion's `InstanceStatus`; `main.ts` maps them. */
export type StatusKind =
  | 'ok'
  | 'connecting'
  | 'disconnected'
  | 'connection_failure'
  | 'authentication_failure'
  | 'insufficient_permissions'
  | 'unknown_error';

export interface ConnectionHooks {
  status(kind: StatusKind, message: string): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  /** The token's command list (for the "Run command" action) was loaded. */
  commandsLoaded?(commands: CommandDescriptor[]): void;
}

export interface ConnectionTuning {
  /** First retry delay while Beacon is unreachable at start-up. Default 1 s. */
  retryMinMs?: number;
  /** Retry delay cap. Default 10 s. */
  retryMaxMs?: number;
  /** Wait this long after a show change before resyncing from REST. Default 300 ms. */
  resyncDebounceMs?: number;
}

/** A readable sentence for a failed command (shown in the Companion log). */
export function describeCommandError(name: string, error: unknown): string {
  if (BeaconError.is(error)) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return `Token rejected by Beacon (command ${name})`;
      case 'FORBIDDEN':
        return `This token is not allowed to run ${name}: ${error.message}`;
      case 'SHOW_LOCKED':
        return `Show Lock is on in Beacon: ${name} is blocked until it is unlocked`;
      case 'RATE_LIMITED':
        return `Beacon is rate limiting this token (command ${name})`;
      case 'VALIDATION':
        return `Beacon rejected the input of ${name}: ${error.message}`;
      default:
        return isNetworkError(error)
          ? `Cannot reach Beacon (command ${name})`
          : `${name} failed: ${error.message}`;
    }
  }
  return `${name} failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Keeps the {@link BeaconStore} in sync with a Beacon server: validates the token, loads the
 * state over REST, follows the WebSocket (`playback`, `show.changes`), resyncs after every
 * reconnect and reports a clear status. It also runs commands (over the socket when it is open,
 * else over REST).
 */
export class BeaconConnection {
  readonly #api: BeaconApi;
  readonly #store: BeaconStore;
  readonly #hooks: ConnectionHooks;
  readonly #display: string;
  readonly #retryMinMs: number;
  readonly #retryMaxMs: number;
  readonly #debounceMs: number;

  #socket: SocketLike | null = null;
  #unsubscribers: (() => void)[] = [];
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #resyncTimer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  #stopped = true;
  #everOpened = false;
  #resyncing: Promise<void> | null = null;
  #resyncAgain = false;
  #actorLabel = '';
  /** Bumped by start/stop so a stale async connect attempt can notice it was cancelled. */
  #generation = 0;

  constructor(
    api: BeaconApi,
    store: BeaconStore,
    hooks: ConnectionHooks,
    display: string,
    tuning: ConnectionTuning = {},
  ) {
    this.#api = api;
    this.#store = store;
    this.#hooks = hooks;
    this.#display = display;
    this.#retryMinMs = tuning.retryMinMs ?? 1000;
    this.#retryMaxMs = tuning.retryMaxMs ?? 10_000;
    this.#debounceMs = tuning.resyncDebounceMs ?? 300;
  }

  start(): void {
    this.stop();
    this.#stopped = false;
    this.#attempt = 0;
    this.#everOpened = false;
    const generation = ++this.#generation;
    void this.#connect(generation);
  }

  stop(): void {
    this.#stopped = true;
    this.#generation++;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#resyncTimer) clearTimeout(this.#resyncTimer);
    this.#retryTimer = undefined;
    this.#resyncTimer = undefined;
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
    this.#socket?.close();
    this.#socket = null;
  }

  /** Run a command: over the open socket, otherwise over REST. */
  async run(name: string, input: unknown): Promise<unknown> {
    try {
      const socket = this.#socket;
      if (socket && socket.state === 'open') return await socket.rawCommand(name, input);
      return await this.#api.runCommand(name, input);
    } catch (error) {
      const message = describeCommandError(name, error);
      this.#hooks.log('warn', message);
      if (BeaconError.is(error) && error.code === 'UNAUTHORIZED') this.#authRejected();
      throw new Error(message, { cause: error });
    }
  }

  // ---- connecting ---------------------------------------------------------------------------

  async #connect(generation: number): Promise<void> {
    this.#store.setConnection('connecting', `Connecting to ${this.#display}`);
    this.#hooks.status('connecting', `Connecting to ${this.#display}`);
    try {
      const me = await this.#api.me();
      if (generation !== this.#generation) return;
      this.#store.setPermissions(me.actor.permissions);
      this.#actorLabel = `${me.actor.displayName}${me.actor.role ? ` (${me.actor.role})` : ''}`;
      await this.#loadCommands();
      await this.#resync();
      if (generation !== this.#generation) return;
      this.#openSocket();
      this.#markConnected();
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#failed(error);
    }
  }

  async #loadCommands(): Promise<void> {
    try {
      const commands = await this.#api.commands();
      this.#hooks.commandsLoaded?.(commands);
    } catch {
      // The built-in command list stays.
    }
  }

  #failed(error: unknown): void {
    if (BeaconError.is(error) && error.code === 'UNAUTHORIZED') {
      this.#authRejected();
      return;
    }
    if (BeaconError.is(error) && error.code === 'FORBIDDEN') {
      const text = `Token has no access to the show data (${error.message}). Use the Operator role.`;
      this.#store.setConnection('error', text);
      this.#hooks.status('insufficient_permissions', text);
      this.#stopped = true;
      return;
    }
    let kind: StatusKind;
    let text: string;
    if (isNetworkError(error)) {
      kind = 'connection_failure';
      text = `Cannot reach Beacon at ${this.#display}. Is it running and listening on the network?`;
    } else {
      kind = 'unknown_error';
      text = `Beacon at ${this.#display} answered unexpectedly: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
    this.#store.setConnection('error', text);
    this.#hooks.status(kind, text);
    this.#hooks.log('warn', text);
    this.#scheduleRetry();
  }

  #authRejected(): void {
    const text = 'Token rejected: it is wrong, revoked or expired. Create a new one in Beacon.';
    this.#store.setConnection('error', 'Token rejected');
    this.#hooks.status('authentication_failure', text);
    this.#hooks.log('error', text);
    this.#teardownSocket();
  }

  #scheduleRetry(): void {
    if (this.#stopped) return;
    const delay = Math.min(this.#retryMaxMs, this.#retryMinMs * 2 ** this.#attempt);
    this.#attempt++;
    const generation = this.#generation;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (generation === this.#generation && !this.#stopped) void this.#connect(generation);
    }, delay);
  }

  #teardownSocket(): void {
    this.#stopped = true;
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
    this.#socket?.close();
    this.#socket = null;
  }

  #markConnected(): void {
    const lock = this.#store.showLock;
    const lockText = lock.locked
      ? ` Show Lock is on${lock.by ? ` (by ${lock.by.displayName})` : ''}: only playback commands work.`
      : '';
    const text = `Connected to ${this.#display} as ${this.#actorLabel}.${lockText}`;
    this.#store.setConnection('connected', 'Connected');
    this.#hooks.status('ok', text);
  }

  // ---- socket -------------------------------------------------------------------------------

  #openSocket(): void {
    const socket = this.#api.createSocket();
    this.#socket = socket;
    const off = this.#unsubscribers;
    off.push(
      socket.subscribe('playback', (event) => {
        const result = this.#store.applyCuelistEvent(event);
        if (result !== 'applied') this.#scheduleResync();
      }),
      socket.subscribe('masters', (event) => {
        this.#store.applyMasters(event);
      }),
      socket.subscribe('tempo', (event) => {
        this.#store.applyTempo(event);
      }),
      socket.subscribe('show.changes', (event) => {
        if (['show', 'cuelist', 'cue', 'settings'].includes(event.entity)) this.#scheduleResync();
      }),
      socket.on('state', (state) => {
        this.#onSocketState(state);
      }),
      socket.on('unauthorized', () => {
        this.#authRejected();
      }),
      socket.on('subscriptionError', ({ topic, error }) => {
        // `show.changes` is a convenience; the others are what the module is for.
        this.#hooks.log('warn', `Cannot subscribe to ${topic}: ${error.message}`);
        if (topic === 'playback') {
          this.#hooks.status(
            'insufficient_permissions',
            `Token cannot follow playback: ${error.message}`,
          );
        }
      }),
      socket.on('error', (error) => {
        this.#hooks.log('debug', `WebSocket: ${error.message}`);
      }),
    );
    socket.connect();
  }

  #onSocketState(state: 'connecting' | 'open' | 'reconnecting' | 'closed'): void {
    if (this.#stopped) return;
    if (state === 'open') {
      if (this.#everOpened) {
        // Back after a drop: events may have been missed, so reload everything.
        void this.#resync().then(
          () => {
            if (!this.#stopped) this.#markConnected();
          },
          (error: unknown) => {
            this.#hooks.log('warn', `Resync failed: ${String(error)}`);
          },
        );
      }
      this.#everOpened = true;
      return;
    }
    if (state === 'reconnecting' && this.#store.phase === 'connected') {
      const text = `Lost the connection to ${this.#display}; reconnecting`;
      this.#store.setConnection('disconnected', 'Disconnected');
      this.#hooks.status('disconnected', text);
      this.#hooks.log('warn', text);
    }
  }

  // ---- resync -------------------------------------------------------------------------------

  #scheduleResync(): void {
    if (this.#stopped || this.#resyncTimer) return;
    this.#resyncTimer = setTimeout(() => {
      this.#resyncTimer = undefined;
      void this.#resync().catch(() => undefined);
    }, this.#debounceMs);
  }

  /** Reload playback, show and cue names over REST. Overlapping calls are merged. */
  #resync(): Promise<void> {
    if (this.#resyncing) {
      this.#resyncAgain = true;
      return this.#resyncing;
    }
    const run = (async () => {
      do {
        this.#resyncAgain = false;
        const [playback, status, cueNames] = await Promise.all([
          this.#api.playback(),
          this.#api.status(),
          this.#api.cueNames(),
        ]);
        this.#store.setCueNames(cueNames);
        this.#store.applyPlaybackState(playback);
        const showName = status.currentShowId ? await this.#api.showName(status.currentShowId) : '';
        this.#store.setShow(showName, status.showLock);
      } while (this.#resyncAgain && !this.#stopped);
    })();
    this.#resyncing = run.finally(() => {
      this.#resyncing = null;
    });
    return this.#resyncing;
  }

  /** Reload now (tests, "refresh" actions). */
  resync(): Promise<void> {
    return this.#resync();
  }
}
