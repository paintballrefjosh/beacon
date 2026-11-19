import { BeaconError, getCommandDefinition, serverMessageSchema } from '@beacon/core';
import type {
  AnyCommandDefinition,
  CommandName,
  CommandOutput,
  CommandRawInput,
} from '@beacon/core';
import { parseOutput } from './commands.js';
import type { InputFor, OutputFor, RawCommandRunner } from './commands.js';
import { schemaForTopic } from './events.js';
import type { EventDataFor } from './events.js';

/** Close code the server uses when the credentials are missing, revoked or expired. */
export const WS_UNAUTHORIZED_CODE = 4401;

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** The slice of the WebSocket API the client uses (browser, Node 24 and `ws` all satisfy it). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface ReconnectOptions {
  /** First retry delay. Default 500 ms. */
  minDelayMs?: number;
  /** Delay cap. Default 10 s. */
  maxDelayMs?: number;
  /** Multiplier per attempt. Default 2. */
  factor?: number;
  /** Fraction of the delay that is randomised (0..1). Default 0.5 ("equal jitter"). */
  jitter?: number;
}

export interface BeaconSocketOptions {
  /** Server origin (`http://host:8080`). Empty in the browser = the page's origin. */
  baseUrl?: string;
  /** Full WebSocket URL override (used as is, without `token`). */
  url?: string;
  /** API token, sent as `?token=` (browsers cannot set headers on a WebSocket). */
  token?: string;
  /** Cookie header for implementations that accept headers (Node `ws`); see `webSocketFactory`. */
  cookie?: string;
  /** Create the socket. Default: the global `WebSocket`. */
  webSocketFactory?: (url: string, options: { cookie?: string }) => WebSocketLike;
  /** Reconnect policy; `false` disables reconnecting. */
  reconnect?: ReconnectOptions | false;
  /** How long a command waits for its result. Default 15 s. */
  commandTimeoutMs?: number;
  /**
   * Called after a connection attempt failed before the socket ever opened. Return `false`
   * when the credentials are no longer valid; the socket then emits `unauthorized` and stops.
   */
  checkAuth?: () => Promise<boolean>;
  /** Randomness seam for tests. */
  random?: () => number;
}

interface SocketEvents {
  state: ConnectionState;
  /** The server rejected the credentials (close code 4401): return to the login screen. */
  unauthorized: undefined;
  /** A protocol error that is not tied to a request, or a message that failed validation. */
  error: BeaconError;
  /** The server refused a subscription (for example a missing permission). */
  subscriptionError: { topic: string; error: BeaconError };
}

type Listener<T> = (value: T) => void;

interface PendingCommand {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  /** Not yet sent (queued while the socket was connecting). */
  message: string | undefined;
}

const OPEN = 1;
const MAX_TOPICS_PER_MESSAGE = 64;

/** The topic to subscribe to on the server: `masters` and `tempo` are views of `playback`. */
function serverTopicOf(topic: string): string {
  return topic === 'masters' || topic === 'tempo' ? 'playback' : topic;
}

function socketUrl(options: BeaconSocketOptions): string {
  if (options.url) return options.url;
  let base = options.baseUrl ?? '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(base)) {
    const location = (globalThis as { location?: { protocol: string; host: string } }).location;
    if (!location) throw new Error('baseUrl is required outside the browser');
    base = `${location.protocol}//${location.host}${base}`;
  }
  const url = new URL(`${base.replace(/\/+$/, '')}/api/v1/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (options.token) url.searchParams.set('token', options.token);
  return url.toString();
}

/**
 * The WebSocket side of the Beacon API (SPEC §9.4): topic subscriptions, commands with request
 * ids and timeouts, automatic reconnect with exponential backoff and jitter, and
 * re-subscription after every reconnect.
 */
export class BeaconSocket implements RawCommandRunner {
  readonly #options: BeaconSocketOptions;
  readonly #reconnect: Required<ReconnectOptions> | null;
  readonly #random: () => number;
  readonly #listeners = new Map<keyof SocketEvents, Set<Listener<never>>>();
  readonly #handlers = new Map<string, Set<Listener<never>>>();
  readonly #pending = new Map<string, PendingCommand>();
  readonly #pendingSubscribes = new Map<string, string[]>();
  #ws: WebSocketLike | null = null;
  #state: ConnectionState = 'closed';
  #attempt = 0;
  #everOpened = false;
  #wanted = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #nextId = 1;

  constructor(options: BeaconSocketOptions = {}) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
    this.#reconnect =
      options.reconnect === false
        ? null
        : {
            minDelayMs: 500,
            maxDelayMs: 10_000,
            factor: 2,
            jitter: 0.5,
            ...options.reconnect,
          };
  }

  // ---- state --------------------------------------------------------------------------------

  get state(): ConnectionState {
    return this.#state;
  }

  /** Observe the connection state; the listener is called on every change. */
  onState(listener: Listener<ConnectionState>): () => void {
    return this.on('state', listener);
  }

  /** `useSyncExternalStore`-style subscribe (no initial call). */
  subscribeState = (listener: () => void): (() => void) => this.onState(() => listener());

  on<E extends keyof SocketEvents>(event: E, listener: Listener<SocketEvents[E]>): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  #emit<E extends keyof SocketEvents>(event: E, value: SocketEvents[E]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      try {
        (listener as Listener<SocketEvents[E]>)(value);
      } catch {
        // A faulty listener must not break the socket.
      }
    }
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#emit('state', state);
  }

  // ---- connection ---------------------------------------------------------------------------

  /** Start connecting (and keep the connection alive until {@link close}). */
  connect(): void {
    if (this.#wanted) return;
    this.#wanted = true;
    this.#attempt = 0;
    this.#everOpened = false;
    this.#open();
  }

  /** Close for good: no reconnect, pending commands fail. */
  close(): void {
    this.#wanted = false;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(1000, 'client closed');
    } catch {
      // already closed
    }
    this.#failPending(BeaconError.internal('The connection was closed'));
    this.#setState('closed');
  }

  #open(): void {
    this.#setState(this.#everOpened || this.#attempt > 0 ? 'reconnecting' : 'connecting');
    let ws: WebSocketLike;
    try {
      const url = socketUrl(this.#options);
      ws = this.#options.webSocketFactory
        ? this.#options.webSocketFactory(url, {
            ...(this.#options.cookie ? { cookie: this.#options.cookie } : {}),
          })
        : new globalThis.WebSocket(url);
    } catch (error) {
      this.#emit('error', BeaconError.internal('Cannot open the WebSocket', error));
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    let opened = false;
    ws.addEventListener('open', () => {
      if (this.#ws !== ws) return;
      opened = true;
      this.#everOpened = true;
      this.#attempt = 0;
      this.#setState('open');
      this.#resubscribe();
      this.#flush();
    });
    ws.addEventListener('message', (event) => {
      if (this.#ws === ws) this.#onMessage(event.data);
    });
    ws.addEventListener('error', () => {
      // A `close` event always follows; reconnect logic lives there.
    });
    ws.addEventListener('close', (event) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      void this.#onClose(event.code, opened);
    });
  }

  async #onClose(code: number, opened: boolean): Promise<void> {
    this.#failPending(BeaconError.internal('The connection was lost'), true);
    this.#pendingSubscribes.clear();
    if (!this.#wanted) return;
    if (code === WS_UNAUTHORIZED_CODE) {
      this.#stopUnauthorized();
      return;
    }
    if (!opened && this.#options.checkAuth) {
      // Browsers report a rejected upgrade (HTTP 401) as a plain failed connection.
      this.#setState('reconnecting');
      const valid = await this.#options.checkAuth().catch(() => true);
      if (!this.#wanted) return;
      if (!valid) {
        this.#stopUnauthorized();
        return;
      }
    }
    this.#scheduleReconnect();
  }

  #stopUnauthorized(): void {
    this.#wanted = false;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#failPending(BeaconError.unauthorized('Session is no longer valid'));
    this.#setState('closed');
    this.#emit('unauthorized', undefined);
  }

  /** The delay before reconnect attempt number `attempt` (0-based), with jitter. */
  retryDelay(attempt: number): number {
    const policy = this.#reconnect;
    if (!policy) return 0;
    const ceiling = Math.min(policy.maxDelayMs, policy.minDelayMs * policy.factor ** attempt);
    const jitter = Math.min(1, Math.max(0, policy.jitter));
    return Math.round(ceiling * (1 - jitter * this.#random()));
  }

  #scheduleReconnect(): void {
    if (!this.#wanted || !this.#reconnect) {
      this.#wanted = false;
      this.#setState('closed');
      return;
    }
    this.#setState('reconnecting');
    const delay = this.retryDelay(this.#attempt);
    this.#attempt++;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#wanted) this.#open();
    }, delay);
  }

  // ---- incoming -----------------------------------------------------------------------------

  #onMessage(data: unknown): void {
    if (typeof data !== 'string') return;
    let raw: unknown;
    try {
      raw = JSON.parse(data) as unknown;
    } catch {
      this.#emit('error', BeaconError.validation('The server sent invalid JSON'));
      return;
    }
    const parsed = serverMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.#emit('error', BeaconError.validation('The server sent an unexpected message'));
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'event':
        this.#dispatch(message.topic, message.data);
        return;
      case 'result': {
        const subscribeTopics = this.#pendingSubscribes.get(message.id);
        if (subscribeTopics) {
          this.#pendingSubscribes.delete(message.id);
          if (!message.ok) {
            const error = BeaconError.fromShape(message.error);
            for (const topic of subscribeTopics) this.#emit('subscriptionError', { topic, error });
          }
          return;
        }
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.output);
        else pending.reject(BeaconError.fromShape(message.error));
        return;
      }
      case 'error': {
        const error = BeaconError.fromShape(message.error);
        const subscribeTopics = message.id ? this.#pendingSubscribes.get(message.id) : undefined;
        if (message.id && subscribeTopics) {
          this.#pendingSubscribes.delete(message.id);
          for (const topic of subscribeTopics) this.#emit('subscriptionError', { topic, error });
          return;
        }
        const pending = message.id ? this.#pending.get(message.id) : undefined;
        if (message.id && pending) {
          this.#pending.delete(message.id);
          clearTimeout(pending.timer);
          pending.reject(error);
          return;
        }
        this.#emit('error', error);
        return;
      }
    }
  }

  /**
   * Route an event from the server. The `playback` topic also carries the Grand Master /
   * blackout (`type: 'masters'`) and the tempo (`type: 'tempo'`); those are delivered to
   * `masters` / `tempo` handlers, so `playback` handlers only ever see cuelist events.
   */
  #dispatch(serverTopic: string, data: unknown): void {
    const type =
      serverTopic === 'playback' && typeof data === 'object' && data !== null
        ? (data as { type?: unknown }).type
        : undefined;
    this.#deliver(type === 'masters' || type === 'tempo' ? type : serverTopic, data);
  }

  #deliver(topic: string, data: unknown): void {
    const handlers = this.#handlers.get(topic);
    if (!handlers || handlers.size === 0) return;
    const schema = schemaForTopic(topic);
    let value = data;
    if (schema) {
      const parsed = schema.safeParse(data);
      if (!parsed.success) {
        this.#emit('error', BeaconError.validation(`Invalid "${topic}" event from the server`));
        return;
      }
      value = parsed.data;
    }
    for (const handler of [...handlers]) {
      try {
        (handler as Listener<unknown>)(value);
      } catch {
        // A faulty handler must not break the others.
      }
    }
  }

  // ---- subscriptions ------------------------------------------------------------------------

  /**
   * Receive events of a topic (`show.changes`, `engine.stats`, `output:1-4`, ...). The topic is
   * subscribed on the server with the first handler and dropped with the last; subscriptions
   * survive reconnects. Returns the unsubscribe function.
   */
  subscribe<T extends string>(topic: T, handler: (data: EventDataFor<T>) => void): () => void {
    let handlers = this.#handlers.get(topic);
    const first = !handlers || handlers.size === 0;
    if (!handlers) {
      handlers = new Set();
      this.#handlers.set(topic, handlers);
    }
    const serverTopic = serverTopicOf(topic);
    handlers.add(handler);
    // Subscribing is idempotent on the server, and a repeat makes it resend the current state.
    if (first) this.#sendSubscribe([serverTopic]);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const set = this.#handlers.get(topic);
      if (!set) return;
      set.delete(handler);
      if (set.size === 0) {
        this.#handlers.delete(topic);
        if (this.#serverRefs(serverTopic) === 0) {
          this.#sendRaw({ type: 'unsubscribe', topics: [serverTopic] });
        }
      }
    };
  }

  #sendSubscribe(topics: string[]): void {
    if (this.#state !== 'open') return; // sent on (re)connect by #resubscribe
    for (let i = 0; i < topics.length; i += MAX_TOPICS_PER_MESSAGE) {
      const chunk = topics.slice(i, i + MAX_TOPICS_PER_MESSAGE);
      const id = `s${this.#nextId++}`;
      this.#pendingSubscribes.set(id, chunk);
      this.#sendRaw({ type: 'subscribe', id, topics: chunk });
    }
  }

  /** How many client topics with handlers use this server topic. */
  #serverRefs(serverTopic: string): number {
    let n = 0;
    for (const [topic, set] of this.#handlers) {
      if (set.size > 0 && serverTopicOf(topic) === serverTopic) n++;
    }
    return n;
  }

  #resubscribe(): void {
    const topics = [...new Set([...this.#handlers.keys()].map(serverTopicOf))];
    if (topics.length > 0) this.#sendSubscribe(topics);
  }

  #sendRaw(message: unknown): boolean {
    const ws = this.#ws;
    if (!ws || ws.readyState !== OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  // ---- commands -----------------------------------------------------------------------------

  /**
   * Run a command by name over the socket and resolve with its raw output. Waits for the
   * connection while it is connecting/reconnecting; rejects at once when the socket is closed.
   * A lost connection rejects commands already sent (they may or may not have run).
   */
  rawCommand(
    name: string,
    input: unknown = {},
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (this.#state === 'closed') {
      return Promise.reject(BeaconError.internal('Not connected to the server'));
    }
    const id = `c${this.#nextId++}`;
    const message = JSON.stringify({ type: 'command', id, name, input: input ?? {} });
    const timeoutMs = options.timeoutMs ?? this.#options.commandTimeoutMs ?? 15_000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new BeaconError('INTERNAL', `Command "${name}" timed out`, {
            details: { timeout: true },
          }),
        );
      }, timeoutMs);
      const pending: PendingCommand = { resolve, reject, timer, message };
      this.#pending.set(id, pending);
      if (this.#state === 'open' && this.#ws?.readyState === OPEN) {
        this.#ws.send(message);
        pending.message = undefined;
      }
    });
  }

  /** Run a command from its core definition, fully typed. */
  async command<D extends AnyCommandDefinition>(
    def: D,
    input: CommandRawInput<D>,
    options: { timeoutMs?: number } = {},
  ): Promise<CommandOutput<D>> {
    return parseOutput(def, await this.rawCommand(def.name, input, options));
  }

  /** Like {@link command}, looking the definition up by name. */
  async commandByName<N extends CommandName>(
    name: N,
    input: InputFor<N>,
    options: { timeoutMs?: number } = {},
  ): Promise<OutputFor<N>> {
    const def = getCommandDefinition(name);
    if (!def) throw BeaconError.notFound(`Unknown command "${name}"`);
    return parseOutput(def, await this.rawCommand(name, input, options)) as OutputFor<N>;
  }

  #flush(): void {
    for (const pending of this.#pending.values()) {
      if (pending.message === undefined) continue;
      if (this.#sendText(pending.message)) pending.message = undefined;
    }
  }

  #sendText(text: string): boolean {
    const ws = this.#ws;
    if (!ws || ws.readyState !== OPEN) return false;
    ws.send(text);
    return true;
  }

  /**
   * Reject commands. After a lost connection only the already-sent ones fail (they may have run);
   * queued ones are kept for the next connection unless `keepQueued` is false.
   */
  #failPending(error: BeaconError, keepQueued = false): void {
    for (const [id, pending] of [...this.#pending]) {
      if (keepQueued && pending.message !== undefined) continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}
